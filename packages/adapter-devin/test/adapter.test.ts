import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DevinNode,
  installHooks,
  loadDevinTranscript,
  parseDevinSession,
  parseHookInput,
  sessionsDbPath,
  uninstallHooks,
} from "../src/index.ts";
import { SESSION_ID, sessionRows, writeSessionsDb } from "./fixture.ts";

/** A chain of messages, each following the one before. */
function chainOf(messages: Record<string, unknown>[]): DevinNode[] {
  return messages.map((message, index) => ({
    node_id: index + 1,
    parent_node_id: index === 0 ? null : index,
    chat_message: JSON.stringify(message),
    created_at: 1_800_000_000 + index,
  }));
}

const call = (name: string, args: unknown = {}) => ({ role: "assistant", content: "", tool_calls: [{ name, arguments: args }] });

describe("parseDevinSession", () => {
  const { session, nodes } = sessionRows();
  const transcript = parseDevinSession(session, nodes);

  test("reads session metadata", () => {
    expect(transcript).toMatchObject({
      sessionId: SESSION_ID,
      cwd: "/work/app",
      startedAt: "2026-11-01T18:00:00.000Z",
      endedAt: "2026-11-01T18:05:00.000Z",
    });
  });

  test("keeps what the person typed and drops injected context, rewound messages and subagents", () => {
    const userTurns = transcript.turns.filter((turn) => turn.role === "user").map((turn) => turn.text);
    expect(userTurns).toEqual([
      "Fix the webhook retry loop in src/webhooks/retry.ts so it backs off exponentially. Share this session.",
      "Also cap it at five attempts.",
    ]);
    const all = transcript.turns.map((turn) => turn.text).join("\n");
    expect(all).not.toContain("You are Devin");
    expect(all).not.toContain("Subagent");
    expect(all).toContain("Capped at five attempts.");
  });

  test("collects edited and patched paths, resolving relative ones against the working directory", () => {
    expect(transcript.touchedPaths).toEqual(["/work/app/src/webhooks/retry.ts", "/work/app/src/webhooks/backoff.ts"]);
    expect(transcript.ranCommands).toBe(true);
  });

  test("collects read paths, including a subagent's and files that were also edited", () => {
    expect(transcript.readPaths).toEqual([
      "/work/app/src/webhooks/retry.ts",
      "/work/app/src/webhooks/queue.ts",
      "/work/app/src/jobs/worker.ts",
    ]);
  });

  test("includes tool calls and their results", () => {
    const tools = transcript.turns.filter((turn) => turn.role === "tool").map((turn) => turn.text);
    expect(tools[0]).toBe('read({"file_path":"/work/app/src/webhooks/retry.ts"})');
    expect(tools).toContain("result: 3 pass, 0 fail");
    expect(tools.some((text) => text.startsWith("apply_patch(*** Begin Patch"))).toBe(true);
  });

  test("detects share calls but not mentions of the tool name", () => {
    expect(transcript.shareRequest).toBe("share");
    const mention = chainOf([{ role: "user", content: "what does share_session do?" }, { role: "assistant", content: "share_session records it." }]);
    expect(parseDevinSession({ id: "s" }, mention).shareRequest).toBeUndefined();
  });

  test("the latest share call wins, under either name Devin gives an MCP tool", () => {
    const stopped = chainOf([
      call("mcp_call_tool", { server_name: "grapevine", tool_name: "share_session" }),
      call("mcp__grapevine__stop_sharing"),
    ]);
    expect(parseDevinSession({ id: "s" }, stopped).shareRequest).toBe("stop");
    const other = chainOf([call("mcp_call_tool", { server_name: "notes", tool_name: "share_session" })]);
    expect(parseDevinSession({ id: "s" }, other).shareRequest).toBeUndefined();
  });

  test("keeps the share call and changed files of messages the conversation no longer reaches", () => {
    const compacted: DevinNode[] = [
      ...chainOf([
        { role: "user", content: "Share this session.", metadata: { is_user_input: true } },
        call("mcp_call_tool", { server_name: "grapevine", tool_name: "share_session" }),
        call("write", { file_path: "/work/app/a.ts" }),
      ]),
      { node_id: 4, parent_node_id: null, chat_message: JSON.stringify({ role: "user", content: "Summary so far." }), created_at: 1_800_000_010 },
      { node_id: 5, parent_node_id: 4, chat_message: JSON.stringify({ role: "assistant", content: "Continuing." }), created_at: 1_800_000_011 },
    ];
    const result = parseDevinSession({ id: "s", main_chain_id: 5 }, compacted);
    expect(result.shareRequest).toBe("share");
    expect(result.touchedPaths).toEqual(["/work/app/a.ts"]);
    expect(result.turns.map((turn) => turn.text)).toEqual(["Summary so far.", "Continuing."]);
  });

  test("a session with only reads ran no commands and edited nothing", () => {
    const result = parseDevinSession({ id: "s" }, chainOf([call("read", { file_path: "/work/app/a.ts" }), call("grep", { pattern: "retry" })]));
    expect(result.touchedPaths).toEqual([]);
    expect(result.readPaths).toEqual(["/work/app/a.ts"]);
    expect(result.ranCommands).toBe(false);
  });

  test("keeps every user message when none is marked as typed", () => {
    const result = parseDevinSession({ id: "s" }, chainOf([{ role: "user", content: "Fix the bug." }, { role: "assistant", content: "Fixed." }]));
    expect(result.turns).toMatchObject([
      { role: "user", text: "Fix the bug." },
      { role: "assistant", text: "Fixed." },
    ]);
  });

  test("keeps whole calls and links each output to its call", () => {
    const { session, nodes } = sessionRows();
    const { turns } = parseDevinSession(session, nodes);
    const edit = turns.find((turn) => turn.tool?.kind === "call" && turn.tool.name === "edit");
    expect(edit?.tool).toMatchObject({ input: { old_string: "delay(1000)", new_string: "delay(backoff(attempt))" } });
    expect(edit?.at).toStartWith("2026-11-01T18:");
    expect(turns.map((turn) => turn.tool)).toContainEqual({ kind: "output", name: "exec", output: "3 pass, 0 fail" });
  });

  test("reads a message once when the chain repeats it", () => {
    const repeated = chainOf([
      { message_id: "a", role: "assistant", content: "Done." },
      { message_id: "a", role: "assistant", content: "Done." },
    ]);
    expect(parseDevinSession({ id: "s" }, repeated).turns).toHaveLength(1);
  });

  test("tolerates empty and malformed input", () => {
    expect(parseDevinSession({ id: "s" }, []).turns).toEqual([]);
    const broken: DevinNode[] = [
      { node_id: 1, parent_node_id: null, chat_message: "{ broken", created_at: 1 },
      { node_id: 2, parent_node_id: 1, chat_message: JSON.stringify({ role: "assistant", content: [{ type: "text", text: "Still here." }] }), created_at: 2 },
      { node_id: 3, parent_node_id: 2, chat_message: JSON.stringify(call("edit", "not json")), created_at: 3 },
    ];
    const result = parseDevinSession({ id: "s" }, broken);
    expect(result.turns.map((turn) => turn.text)).toEqual(["Still here.", "edit(not json)"]);
    expect(result.touchedPaths).toEqual([]);
  });
});

describe("loadDevinTranscript", () => {
  const db = join(mkdtempSync(join(tmpdir(), "grapevine-devin-")), "sessions.db");
  writeSessionsDb(db);

  test("reads one session from Devin's session database", () => {
    const { session, nodes } = sessionRows();
    expect(loadDevinTranscript(db, SESSION_ID)).toEqual(parseDevinSession(session, nodes));
  });

  test("says which session is missing", () => {
    expect(() => loadDevinTranscript(db, "nope")).toThrow('No Devin session "nope"');
  });
});

describe("parseHookInput", () => {
  const env = { XDG_DATA_HOME: "/data", DEVIN_PROJECT_DIR: "/work/app" };

  test("accepts Devin's Stop payload, which names no transcript or directory", () => {
    const raw = JSON.stringify({ hook_event_name: "Stop", session_id: "s1", prompt_id: "p1", stop_hook_active: false });
    expect(parseHookInput(raw, env)).toEqual({
      session_id: "s1",
      transcript_path: "/data/devin/cli/sessions.db",
      cwd: "/work/app",
      hook_event_name: "Stop",
    });
  });

  test("prefers the payload's directory when Devin sends one", () => {
    expect(parseHookInput(JSON.stringify({ session_id: "s1", cwd: "/work/other" }), env)?.cwd).toBe("/work/other");
    expect(parseHookInput(JSON.stringify({ session_id: "s1" }), { XDG_DATA_HOME: "/data" })?.cwd).toBeUndefined();
  });

  test("rejects payloads without a session", () => {
    expect(parseHookInput(JSON.stringify({ hook_event_name: "Stop" }), env)).toBeNull();
    expect(parseHookInput("not json", env)).toBeNull();
  });

  test("finds the session database under XDG_DATA_HOME", () => {
    expect(sessionsDbPath({ XDG_DATA_HOME: "/data" })).toBe("/data/devin/cli/sessions.db");
  });
});

describe("installHooks", () => {
  const command = "bun /opt/grapevine/main.ts hook devin";
  const other = { hooks: [{ type: "command", command: "other-tool turn-end", timeout: 10 }] };

  test("adds Stop and SessionEnd hooks next to existing ones and settings, idempotently", () => {
    const { file, changed } = installHooks({ version: 1, hooks: { Stop: [other] } }, command);
    expect(changed).toBe(true);
    expect(file.version).toBe(1);
    expect(file.hooks?.Stop).toHaveLength(2);
    expect(file.hooks?.SessionEnd?.[0]?.hooks?.[0]).toEqual({ type: "command", command, timeout: 10 });
    expect(installHooks(file, command).changed).toBe(false);
  });

  test("updates the command when the checkout moves", () => {
    const { file } = installHooks({}, command);
    const moved = installHooks(file, "bun /new/grapevine/main.ts hook devin");
    expect(moved.changed).toBe(true);
    expect(moved.file.hooks?.Stop).toHaveLength(1);
  });

  test("uninstall removes only grapevine hooks", () => {
    const { file } = installHooks({ version: 1, hooks: { Stop: [other] } }, command);
    expect(uninstallHooks(file)).toEqual({ file: { version: 1, hooks: { Stop: [other] } }, changed: true });
    expect(uninstallHooks(installHooks({ version: 1 }, command).file).file).toEqual({ version: 1 });
  });
});
