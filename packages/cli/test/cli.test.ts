import { describe, expect, setDefaultTimeout, test } from "bun:test";
import type { ContextRecord } from "@chensterman/grapevine-core";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SESSION_ID as DEVIN_SESSION_ID, writeSessionsDb } from "../../adapter-devin/test/fixture.ts";
import { multiRepoWorkspace } from "../../core/test/workspace.ts";

const CLI = join(import.meta.dir, "..", "src", "main.ts");
const FIXTURE = join(import.meta.dir, "..", "..", "adapter-claude-code", "test", "fixtures", "session.jsonl");
const CODEX_FIXTURE = join(import.meta.dir, "..", "..", "adapter-codex", "test", "fixtures", "session.jsonl");
const CURSOR_FIXTURE = join(import.meta.dir, "..", "..", "adapter-cursor", "test", "fixtures", "session.jsonl");

// Every test spawns the CLI, and cold starts on CI runners can exceed the 5s default.
setDefaultTimeout(30_000);

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `grapevine-${prefix}-`));
}

/** Isolated environment: own grapevine home and HOME, no API keys, no `claude` on PATH. */
function sandbox() {
  const home = tempDir("home");
  const grapevineHome = join(home, ".grapevine");
  mkdirSync(grapevineHome, { recursive: true });
  writeFileSync(join(grapevineHome, "config.json"), JSON.stringify({ capture: { detectPr: false } }));
  const env = {
    ...process.env,
    HOME: home,
    GRAPEVINE_HOME: grapevineHome,
    ANTHROPIC_API_KEY: "",
    OPENAI_API_KEY: "",
    GRAPEVINE_ANTHROPIC_API_KEY: "",
    GRAPEVINE_OPENAI_API_KEY: "",
    XDG_DATA_HOME: "",
    DEVIN_PROJECT_DIR: "",
    CLAUDE_CONFIG_DIR: "",
    CODEX_HOME: "",
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
  };
  const run = (args: string[], options: { cwd?: string; stdin?: string } = {}) => {
    const result = Bun.spawnSync([process.execPath, CLI, ...args], {
      cwd: options.cwd ?? home,
      env,
      stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
    });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
  return { home, grapevineHome, run };
}

async function waitForLog(path: string, needle: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !(existsSync(path) && readFileSync(path, "utf8").includes(needle))) {
    await Bun.sleep(100);
  }
}

/** A git repo on a feature branch plus a Claude Code transcript whose paths point into it. */
function repoWithTranscript(): { repo: string; transcript: string } {
  const repo = tempDir("repo");
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "dev@acme.com");
  git("config", "user.name", "Dev");
  git("config", "commit.gpgsign", "false");
  git("remote", "add", "origin", "https://github.com/acme/app.git");
  writeFileSync(join(repo, "README.md"), "hi");
  git("add", ".");
  git("commit", "-qm", "init");
  git("checkout", "-qb", "leon/eng-42-retry-backoff");
  mkdirSync(join(repo, "src", "webhooks"), { recursive: true });
  writeFileSync(join(repo, "src", "webhooks", "retry.ts"), "export {}");

  const transcript = join(repo, "..", `${repo.split("/").pop()}-session.jsonl`);
  writeFileSync(transcript, readFileSync(FIXTURE, "utf8").replaceAll("/work/app", repo));
  return { repo, transcript };
}

/** A sync target module that keeps each record as a JSON file in a folder, standing in for a team's shared place. */
const FOLDER_TARGET = `
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function createSyncTarget({ folder }) {
  mkdirSync(folder, { recursive: true });
  const file = (id) => join(folder, id + ".json");
  return {
    put: async (record) => writeFileSync(file(record.id), JSON.stringify(record)),
    remove: async (id) => rmSync(file(id), { force: true }),
    list: async () =>
      readdirSync(folder).map((name) => ({ id: name.slice(0, -".json".length), version: String(statSync(join(folder, name)).mtimeMs) })),
    get: async (id) => (existsSync(file(id)) ? JSON.parse(readFileSync(file(id), "utf8")) : null),
  };
}
`;

describe("grapevine CLI", () => {
  test("prints usage", () => {
    const { run } = sandbox();
    expect(run(["--help"]).stdout).toContain("grapevine init");
    expect(run(["nope"]).code).toBe(1);
  });

  test("exports a full, redacted chat for each agent to a private file", () => {
    const { home, grapevineHome, run } = sandbox();
    const transcript = join(home, "session.jsonl");
    const secret = `ghp_${"a1".repeat(20)}`;
    const leak = { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `Used ${secret}` }] } };
    writeFileSync(transcript, `${readFileSync(FIXTURE, "utf8").trimEnd()}\n${JSON.stringify(leak)}\n`);
    writeSessionsDb(join(home, ".local", "share", "devin", "cli", "sessions.db"));

    for (const args of [
      ["--transcript", transcript],
      ["--agent", "codex", "--transcript", CODEX_FIXTURE],
      ["--agent", "cursor", "--transcript", CURSOR_FIXTURE],
      ["--agent", "devin", "--session", DEVIN_SESSION_ID],
    ]) {
      const result = run(["export", ...args]);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      const path = result.stdout.match(/^Wrote (.+)$/m)?.[1] ?? "";
      expect(dirname(path)).toBe(join(grapevineHome, "exports"));
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const text = readFileSync(path, "utf8");
      const [header, ...turns] = text.trimEnd().split("\n").map((line) => JSON.parse(line));
      expect(header.schema).toBe("grapevine.chat/v1");
      expect(turns[0].kind).toBe("prompt");
      expect(turns.some((turn: { kind: string }) => turn.kind === "tool_call")).toBe(true);
      expect(text).not.toContain(secret);
    }
    expect(existsSync(join(grapevineHome, "grapevine.db"))).toBe(false);
  });

  test("preview writes a private bundle for each agent, found by session id, and sends nothing", () => {
    const { home, grapevineHome, run } = sandbox();
    const { repo, transcript } = repoWithTranscript();
    const place = (path: string, text: string) => {
      mkdirSync(dirname(join(home, path)), { recursive: true });
      writeFileSync(join(home, path), text.replaceAll("/work/app", repo));
    };
    place(".claude/projects/-work-app/sess-123.jsonl", readFileSync(transcript, "utf8"));
    place(".codex/sessions/2026/11/01/rollout-2026-11-01T10-00-00-thread-1.jsonl", readFileSync(CODEX_FIXTURE, "utf8"));
    place(".cursor/projects/work-app/agent-transcripts/conv-9/conv-9.jsonl", readFileSync(CURSOR_FIXTURE, "utf8"));
    writeSessionsDb(join(home, ".local", "share", "devin", "cli", "sessions.db"), repo);
    // A sync target that would leave a mark if anything were pushed.
    const folder = join(home, "team");
    writeFileSync(join(home, "target.ts"), FOLDER_TARGET);
    writeFileSync(join(grapevineHome, "config.json"), JSON.stringify({ sync: { target: join(home, "target.ts"), options: { folder } } }));

    for (const [agent, session] of [
      ["claude-code", "sess-123"],
      ["codex", "thread-1"],
      ["cursor", "conv-9"],
      ["devin", DEVIN_SESSION_ID],
    ] as const) {
      const args = ["preview", "--agent", agent, "--session", session];
      const result = run([...args, "--json"], { cwd: repo });
      expect(result.stderr).toBe("");
      const { dir, manifest, approval } = JSON.parse(result.stdout);
      expect(dir).toBe(join(grapevineHome, "exports", `${agent}-${session}`));
      expect(readdirSync(dir).sort()).toEqual(["chat.jsonl", "manifest.json"]);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      for (const name of readdirSync(dir)) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);

      const chat = readFileSync(join(dir, "chat.jsonl"));
      const written = readFileSync(join(dir, "manifest.json"));
      expect(JSON.parse(written.toString())).toEqual(manifest);
      expect(manifest).toMatchObject({ schema: "grapevine.share/v1", agent, sessionKey: `${agent}:${session}` });
      expect(manifest.chatSha256).toBe(createHash("sha256").update(chat).digest("hex"));
      expect(approval).toBe(createHash("sha256").update(chat).update(written).digest("hex"));
      const header = JSON.parse(chat.toString().split("\n")[0]!);
      expect(manifest).toMatchObject({ counts: header.counts, redactions: header.redactions, startedAt: header.startedAt });
      expect(manifest.repos).toMatchObject([{ repo: "github.com/acme/app", branch: "leon/eng-42-retry-backoff" }]);
      expect(manifest.repos[0].paths).toEqual(["src/webhooks/backoff.ts", "src/webhooks/retry.ts"]);
      expect(manifest.summary.task).toStartWith("Fix the webhook retry loop");
      expect(manifest.firstPrompt).toStartWith("Fix the webhook retry loop");
      expect(chat.toString() + written.toString()).not.toContain("sk-ant-");

      const shown = run(args, { cwd: repo }).stdout;
      expect(shown).toContain("First prompt: Fix the webhook retry loop");
      expect(shown).toContain(`Bundle: ${dir}`);
      expect(shown).toContain(`Approval: ${approval}`);
      expect(shown).toContain("Nothing was sent.");
    }
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(join(grapevineHome, "grapevine.db"))).toBe(false);
  });

  test("preview refuses an unknown session, a bad summary, and a folder that holds other files", () => {
    const { home, run } = sandbox();
    const { repo, transcript } = repoWithTranscript();
    expect(run(["preview", "--session", "nope"]).stderr).toContain('No claude-code session "nope"');
    expect(run(["preview", "--session", "../x"]).stderr).toContain('No claude-code session "../x"');
    expect(run(["preview"]).stderr).toContain("needs --transcript <file> or --session <id>");

    const summary = join(home, "summary.json");
    writeFileSync(summary, JSON.stringify({ task: "Fix retries", dead_ends: [] }));
    const bad = run(["preview", "--transcript", transcript, "--summary", summary]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("dead_ends");
    expect(bad.stderr).toContain('"deadEnds"');

    const mode = statSync(repo).mode;
    const occupied = run(["preview", "--transcript", transcript, "--out", repo]);
    expect(occupied.code).toBe(1);
    expect(occupied.stderr).toContain("already holds other files");
    expect(statSync(repo).mode).toBe(mode);
  });

  test("preview and capture take a summary written by the agent", () => {
    const { home, run } = sandbox();
    const { transcript } = repoWithTranscript();
    const summary = join(home, "summary.json");
    writeFileSync(
      summary,
      JSON.stringify({
        task: "Make webhook retries back off",
        decisions: [{ text: "Capped exponential backoff with jitter", paths: ["src/webhooks/retry.ts"] }],
        deadEnds: [{ text: "Rewrote everything in Haskell" }],
        status: "done",
      }),
    );
    const expected = {
      task: "Make webhook retries back off",
      decisions: [{ text: "Capped exponential backoff with jitter", paths: ["src/webhooks/retry.ts"] }],
      deadEnds: [],
      status: "done",
    };
    const preview = run(["preview", "--transcript", transcript, "--summary", summary, "--json"]);
    expect(preview.stderr).toContain("Dropped 1 summary item(s)");
    expect(JSON.parse(preview.stdout).manifest.summary).toMatchObject(expected);

    const [record] = JSON.parse(run(["capture", "--transcript", transcript, "--summary", summary, "--json"]).stdout) as [ContextRecord];
    expect(record).toMatchObject(expected);
  });

  test("export says so when the transcript has no user messages", () => {
    const { run } = sandbox();
    const result = run(["export", "--agent", "cursor", "--transcript", CODEX_FIXTURE]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("pass --agent");
  });

  test("captures a transcript and finds it by path and text", () => {
    const { run } = sandbox();
    const { repo, transcript } = repoWithTranscript();

    const captured = run(["capture", "--transcript", transcript, "--summarizer", "heuristic", "--json"]);
    expect(captured.code).toBe(0);
    const [record, ...others] = JSON.parse(captured.stdout) as [ContextRecord];
    expect(others).toEqual([]);
    expect(record.repo).toBe("github.com/acme/app");
    expect(record.branch).toBe("leon/eng-42-retry-backoff");
    expect(record.task).toBe("Fix the webhook retry loop in src/webhooks/retry.ts so it backs off exponentially.");
    expect(record.paths.sort()).toEqual(["src/webhooks/backoff.ts", "src/webhooks/retry.ts"]);
    expect(JSON.stringify(record)).not.toContain("sk-ant-");

    const recaptured = JSON.parse(
      run(["capture", "--transcript", transcript, "--summarizer", "heuristic", "--json"]).stdout,
    ) as ContextRecord[];
    expect(recaptured.map((again) => again.id)).toEqual([record.id]);

    const byPath = run(["search", "-p", "webhooks/retry.ts", "--json"], { cwd: join(repo, "src") });
    expect(byPath.code).toBe(0);
    const results = JSON.parse(byPath.stdout) as { record: ContextRecord }[];
    expect(results.map((result) => result.record.id)).toEqual([record.id]);

    expect(run(["search", "webhook", "retry"], { cwd: repo }).stdout).toContain("### Fix the webhook retry loop");
    expect(run(["search", "-p", "src/webhooks/retry.ts"], { cwd: tempDir("elsewhere") }).stdout).toContain(
      "No matching records.",
    );
    expect(run(["recent", "--all-repos"]).stdout).toContain("Fix the webhook retry loop");
  });

  test("a session in a workspace folder outside git is recorded under the repo it changed", () => {
    const { run } = sandbox();
    const workspace = multiRepoWorkspace();
    const transcript = join(workspace, "session.jsonl");
    writeFileSync(transcript, readFileSync(FIXTURE, "utf8").replaceAll("/work/app", join(workspace, "app")));

    const captured = run(["capture", "--transcript", transcript, "--cwd", workspace, "--summarizer", "heuristic", "--json"]);
    const records = JSON.parse(captured.stdout) as ContextRecord[];
    expect(records.map((record) => [record.repo, record.branch, record.author, record.paths.sort()])).toEqual([
      ["github.com/acme/app", "main", "dev@acme.com", ["src/webhooks/backoff.ts", "src/webhooks/retry.ts"]],
    ]);

    const byPath = run(["search", "-p", "app/src/webhooks/retry.ts", "--json"], { cwd: workspace });
    expect((JSON.parse(byPath.stdout) as { record: ContextRecord }[]).map((result) => result.record.id)).toEqual([
      records[0]!.id,
    ]);
    expect(run(["recent"], { cwd: workspace }).stdout).toContain("### Fix the webhook retry loop");
    expect(run(["recent"], { cwd: join(workspace, "lib") }).stdout).toContain("No sessions recorded yet.");
  });

  test("hook captures in the background and throttles mid-session captures", async () => {
    const { grapevineHome, run } = sandbox();
    const { repo, transcript } = repoWithTranscript();
    const payload = (event: string) =>
      JSON.stringify({ session_id: "sess-123", transcript_path: transcript, cwd: repo, hook_event_name: event });

    expect(run(["hook", "claude-code"], { stdin: "not json" }).code).toBe(0);
    expect(run(["hook", "claude-code"], { stdin: payload("Stop") }).code).toBe(0);

    const logPath = join(grapevineHome, "logs", "capture.log");
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !(existsSync(logPath) && readFileSync(logPath, "utf8").includes("captured"))) {
      await Bun.sleep(100);
    }
    expect(readFileSync(logPath, "utf8")).toContain("captured");

    const lines = () => readFileSync(logPath, "utf8").split("\n").filter(Boolean).length;
    const before = lines();
    run(["hook", "claude-code"], { stdin: payload("Stop") });
    await Bun.sleep(1500);
    expect(lines()).toBe(before);
  });

  test("cursor hook captures using the workspace root", async () => {
    const { grapevineHome, run } = sandbox();
    const { repo } = repoWithTranscript();
    const transcript = join(repo, "..", `${repo.split("/").pop()}-conv-9.jsonl`);
    writeFileSync(transcript, readFileSync(CURSOR_FIXTURE, "utf8").replaceAll("/work/app", repo));
    const stdin = JSON.stringify({
      conversation_id: "conv-9",
      session_id: "conv-9",
      transcript_path: transcript,
      hook_event_name: "sessionEnd",
      workspace_roots: [repo],
    });

    expect(run(["hook", "cursor"], { stdin }).code).toBe(0);
    const logPath = join(grapevineHome, "logs", "capture.log");
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !(existsSync(logPath) && readFileSync(logPath, "utf8").includes("captured"))) {
      await Bun.sleep(100);
    }
    expect(readFileSync(logPath, "utf8")).toContain("captured");

    const [record] = JSON.parse(run(["recent", "--json"], { cwd: repo }).stdout) as ContextRecord[];
    expect(record?.agent).toBe("cursor");
    expect(record?.repo).toBe("github.com/acme/app");
    expect(record?.paths.sort()).toEqual(["src/webhooks/backoff.ts", "src/webhooks/retry.ts"]);
    expect(record?.task).toBe("Fix the webhook retry loop in src/webhooks/retry.ts so it backs off exponentially.");
  });

  test("hook ignores sessions that were never shared, unless capture mode is always", async () => {
    const { grapevineHome, run } = sandbox();
    const { repo, transcript } = repoWithTranscript();
    const unshared = readFileSync(transcript, "utf8")
      .split("\n")
      .map((line) => line.replace(/\{"type":"tool_use","id":"t0","name":"mcp__grapevine__share_session","input":\{\}\},/, ""))
      .join("\n");
    writeFileSync(transcript, unshared);
    const stdin = JSON.stringify({ session_id: "sess-123", transcript_path: transcript, cwd: repo, hook_event_name: "SessionEnd" });
    const logPath = join(grapevineHome, "logs", "capture.log");

    expect(run(["hook", "claude-code"], { stdin }).code).toBe(0);
    await Bun.sleep(1500);
    expect(existsSync(logPath) && readFileSync(logPath, "utf8").includes("captured")).toBe(false);

    writeFileSync(join(grapevineHome, "config.json"), JSON.stringify({ capture: { detectPr: false, mode: "always" } }));
    run(["hook", "claude-code"], { stdin });
    await waitForLog(logPath, "captured");
    expect(readFileSync(logPath, "utf8")).toContain("with heuristic");
  });

  test("stop_sharing deletes the session's record", async () => {
    const { grapevineHome, run } = sandbox();
    const { repo, transcript } = repoWithTranscript();
    const payload = (event: string) =>
      JSON.stringify({ session_id: "sess-123", transcript_path: transcript, cwd: repo, hook_event_name: event });

    run(["hook", "claude-code"], { stdin: payload("SessionEnd") });
    await waitForLog(join(grapevineHome, "logs", "capture.log"), "captured");
    expect(JSON.parse(run(["recent", "--json"], { cwd: repo }).stdout)).toHaveLength(1);

    const stop = {
      type: "assistant",
      sessionId: "sess-123",
      message: { role: "assistant", content: [{ type: "tool_use", id: "t9", name: "mcp__grapevine__stop_sharing", input: {} }] },
    };
    writeFileSync(transcript, `${readFileSync(transcript, "utf8")}\n${JSON.stringify(stop)}\n`);
    expect(run(["hook", "claude-code"], { stdin: payload("Stop") }).code).toBe(0);
    expect(JSON.parse(run(["recent", "--json"], { cwd: repo }).stdout)).toEqual([]);
  });

  test("key set reads a key from stdin; status reports its source but never the key", () => {
    const { grapevineHome, run } = sandbox();
    expect(run(["status"]).stdout).toContain("Capture: opt-in");
    expect(run(["status"]).stdout).toContain("Summarizer: heuristic");

    const saved = run(["key", "set", "openai"], { stdin: "not-a-real-key\n" });
    expect(saved.code).toBe(0);
    expect(saved.stdout + saved.stderr).not.toContain("not-a-real-key");
    expect(statSync(join(grapevineHome, "credentials.json")).mode & 0o777).toBe(0o600);

    const status = run(["status"]).stdout;
    expect(status).toContain("openai-compatible (gpt-5-mini), key from saved openai key");
    expect(status).not.toContain("not-a-real-key");

    expect(run(["key", "remove", "openai"]).code).toBe(0);
    expect(run(["status"]).stdout).toContain("Summarizer: heuristic");
  });

  test("hook exits 0 and logs to GRAPEVINE_HOME when config is corrupt", () => {
    const { grapevineHome, run } = sandbox();
    writeFileSync(join(grapevineHome, "config.json"), "{ broken");
    const stdin = JSON.stringify({ session_id: "s", transcript_path: "/nope.jsonl" });

    expect(run(["hook", "claude-code"], { stdin }).code).toBe(0);
    expect(readFileSync(join(grapevineHome, "logs", "hook.log"), "utf8")).toContain("hook failed");
  });

  test("init installs hooks and MCP config idempotently, uninstall removes them", () => {
    const { home, run } = sandbox();
    mkdirSync(join(home, ".claude"));
    mkdirSync(join(home, ".cursor"));
    mkdirSync(join(home, ".codex"));
    const claudeSettings = join(home, ".claude", "settings.json");
    writeFileSync(claudeSettings, JSON.stringify({ model: "opus" }));
    const codexHooksPath = join(home, ".codex", "hooks.json");
    const otherCodexHook = { hooks: { Stop: [{ hooks: [{ type: "command", command: "other-tool turn-end", timeout: 10 }] }] } };
    writeFileSync(codexHooksPath, JSON.stringify(otherCodexHook));
    mkdirSync(join(home, ".config", "devin"), { recursive: true });
    const devinConfigPath = join(home, ".config", "devin", "config.json");
    writeFileSync(devinConfigPath, JSON.stringify({ version: 1 }));

    const first = run(["init"]);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("context_for");
    const settings = JSON.parse(readFileSync(claudeSettings, "utf8"));
    expect(settings.model).toBe("opus");
    expect(settings.hooks.Stop[0].hooks[0].command).toContain("hook claude-code");
    expect(settings.hooks.SessionEnd).toHaveLength(1);
    expect(existsSync(`${claudeSettings}.grapevine-backup`)).toBe(true);
    const cursor = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"));
    expect(cursor.mcpServers.grapevine.args.at(-1)).toBe("mcp");
    const cursorHooksPath = join(home, ".cursor", "hooks.json");
    const cursorHooks = JSON.parse(readFileSync(cursorHooksPath, "utf8"));
    expect(cursorHooks.version).toBe(1);
    expect(cursorHooks.hooks.stop[0].command).toContain("hook cursor");
    expect(cursorHooks.hooks.sessionEnd).toHaveLength(1);
    const codexHooks = JSON.parse(readFileSync(codexHooksPath, "utf8"));
    expect(codexHooks.hooks.Stop).toHaveLength(2);
    expect(codexHooks.hooks.SessionEnd[0].hooks[0].command).toContain("hook codex");
    expect(first.stdout).toContain("codex CLI not found; register manually with: codex mcp add grapevine --");
    expect(first.stdout).toContain("trust grapevine's hooks in Codex");
    const devinConfig = JSON.parse(readFileSync(devinConfigPath, "utf8"));
    expect(devinConfig.version).toBe(1);
    expect(devinConfig.hooks.Stop[0].hooks[0].command).toContain("hook devin");
    expect(devinConfig.hooks.SessionEnd).toHaveLength(1);
    const devinMcpPath = join(home, ".config", "devin", "mcp_config.json");
    expect(JSON.parse(readFileSync(devinMcpPath, "utf8")).mcpServers.grapevine.args.at(-1)).toBe("mcp");

    const second = run(["init"]).stdout;
    expect(second).toContain("Cursor hooks already installed");
    expect(second).toContain("Codex hooks already installed");
    expect(second).toContain("Devin MCP server already registered");
    expect(second).toContain("Devin hooks already installed");

    expect(run(["uninstall"]).code).toBe(0);
    expect(JSON.parse(readFileSync(claudeSettings, "utf8"))).toEqual({ model: "opus" });
    expect(JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers).toEqual({});
    expect(JSON.parse(readFileSync(cursorHooksPath, "utf8"))).toEqual({ version: 1, hooks: {} });
    expect(JSON.parse(readFileSync(codexHooksPath, "utf8"))).toEqual(otherCodexHook);
    expect(JSON.parse(readFileSync(devinConfigPath, "utf8"))).toEqual({ version: 1 });
    expect(JSON.parse(readFileSync(devinMcpPath, "utf8")).mcpServers).toEqual({});
  });

  test("devin hook captures a shared Devin session from Devin's session database", async () => {
    const { home, grapevineHome, run } = sandbox();
    const { repo } = repoWithTranscript();
    writeSessionsDb(join(home, ".local", "share", "devin", "cli", "sessions.db"), repo);
    // Devin's payload names the session only.
    const stdin = JSON.stringify({ session_id: DEVIN_SESSION_ID, prompt_id: "p1", hook_event_name: "SessionEnd" });

    expect(run(["hook", "devin"], { stdin }).code).toBe(0);
    await waitForLog(join(grapevineHome, "logs", "capture.log"), "captured");
    const recent = run(["recent", "--json"], { cwd: repo });
    expect(recent.stderr).toBe("");
    const [record] = JSON.parse(recent.stdout) as ContextRecord[];
    expect(record?.agent).toBe("devin");
    expect(record?.sessionKey).toBe(`devin:${DEVIN_SESSION_ID}`);
    expect(record?.paths).toContain("src/webhooks/backoff.ts");
    expect(record?.task).toStartWith("Fix the webhook retry loop");
  });

  test("devin hook exits 0 and logs when Devin has no such session", () => {
    const { home, grapevineHome, run } = sandbox();
    writeSessionsDb(join(home, ".local", "share", "devin", "cli", "sessions.db"));

    expect(run(["hook", "devin"], { stdin: JSON.stringify({ session_id: "nope", hook_event_name: "Stop" }) }).code).toBe(0);
    expect(readFileSync(join(grapevineHome, "logs", "hook.log"), "utf8")).toContain('No Devin session "nope"');
    expect(run(["capture", "--agent", "devin"]).stderr).toContain("needs --session <id>");
  });

  test("codex hook captures a shared Codex session", async () => {
    const { grapevineHome, run } = sandbox();
    const { repo } = repoWithTranscript();
    const transcript = join(repo, "..", `${repo.split("/").pop()}-rollout.jsonl`);
    writeFileSync(transcript, readFileSync(CODEX_FIXTURE, "utf8").replaceAll("/work/app", repo));
    const stdin = JSON.stringify({ session_id: "thread-1", transcript_path: transcript, cwd: repo, hook_event_name: "SessionEnd" });

    expect(run(["hook", "codex"], { stdin }).code).toBe(0);
    await waitForLog(join(grapevineHome, "logs", "capture.log"), "captured");
    const recent = run(["recent", "--json"], { cwd: repo });
    expect(recent.stderr).toBe("");
    const [record] = JSON.parse(recent.stdout) as ContextRecord[];
    expect(record?.agent).toBe("codex");
    expect(record?.sessionKey).toBe("codex:thread-1");
    expect(record?.paths).toContain("src/webhooks/backoff.ts");
    expect(record?.task).toStartWith("Fix the webhook retry loop");
  });

  test("shares records through a sync target: a teammate finds a capture, then loses it when sharing stops", async () => {
    const ana = sandbox();
    const ben = sandbox();
    const { repo, transcript } = repoWithTranscript();
    const folder = join(tempDir("team"), "records");
    const target = join(tempDir("plugin"), "folder-target.ts");
    writeFileSync(target, FOLDER_TARGET);
    const config = JSON.stringify({ capture: { detectPr: false }, sync: { target, options: { folder } } });
    for (const { grapevineHome } of [ana, ben]) writeFileSync(join(grapevineHome, "config.json"), config);

    expect(ana.run(["status"]).stdout).toContain(`Sync: ${target}. 0 change(s) waiting to be pushed. Nothing pulled yet.`);
    const captured = ana.run(["capture", "--transcript", transcript, "--summarizer", "heuristic", "--json"]);
    const [record] = JSON.parse(captured.stdout) as [ContextRecord];

    // Nothing leaves until Ana has seen this version and approved it.
    expect(captured.stderr).toContain("1 record(s) stay on this machine until you approve them");
    expect(ana.run(["sync"]).stdout).toStartWith("Pushed 0, removed 0, 1 waiting for your approval");
    expect(existsSync(folder) ? readdirSync(folder) : []).toEqual([]);
    expect(ana.run(["status"]).stdout).toMatch(/1 record\(s\) waiting for your approval: .+ review\. 0 change\(s\) waiting/);
    const review = ana.run(["review"]).stdout;
    expect(review).toContain(`Task: ${record.task}`);
    expect(review).toContain("Author: dev@acme.com");
    expect(review).toContain("Nothing was sent.");
    const [waiting] = JSON.parse(ana.run(["review", "--json"]).stdout) as [{ code: string; record: ContextRecord }];
    expect(review).toContain(`approve ${waiting.code}`);
    expect(waiting.record).not.toHaveProperty("transcriptRef");
    const wrong = ana.run(["approve", "0000000000000000"]);
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain("No waiting record has code");
    expect(ana.run(["approve", waiting.code]).stdout).toBe("Sent 1 record(s).\n");
    expect(ana.run(["review"]).stdout).toBe("Nothing is waiting for your approval.\n");

    const shared = JSON.parse(readFileSync(join(folder, `${record.id}.json`), "utf8")) as ContextRecord;
    expect(shared).toMatchObject({ id: record.id, task: record.task, paths: [...record.paths].sort() });
    expect(shared).not.toHaveProperty("transcriptRef");

    // A lookup on the teammate's machine pulls first.
    const found = ben.run(["search", "-p", "src/webhooks/retry.ts", "--json"], { cwd: repo });
    expect((JSON.parse(found.stdout) as { record: ContextRecord }[]).map((result) => result.record.id)).toEqual([record.id]);
    expect(ben.run(["status"]).stdout).toContain("Last pull just now.");

    const stop = {
      type: "assistant",
      sessionId: "sess-123",
      message: { role: "assistant", content: [{ type: "tool_use", id: "t9", name: "mcp__grapevine__stop_sharing", input: {} }] },
    };
    writeFileSync(transcript, `${readFileSync(transcript, "utf8")}\n${JSON.stringify(stop)}\n`);
    const stdin = JSON.stringify({ session_id: "sess-123", transcript_path: transcript, cwd: repo, hook_event_name: "Stop" });
    expect(ana.run(["hook", "claude-code"], { stdin }).code).toBe(0);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && existsSync(join(folder, `${record.id}.json`))) await Bun.sleep(100);
    expect(existsSync(join(folder, `${record.id}.json`))).toBe(false);

    expect(ben.run(["sync"]).stdout).toBe("Pushed 0, removed 0.\nPulled 0 new or changed, removed 1.\n");
    expect(JSON.parse(ben.run(["recent", "--json"], { cwd: repo }).stdout)).toEqual([]);
  });

  test("a sync target that cannot load never fails a capture or a lookup", () => {
    const { grapevineHome, run } = sandbox();
    const { repo, transcript } = repoWithTranscript();
    writeFileSync(
      join(grapevineHome, "config.json"),
      JSON.stringify({ capture: { detectPr: false }, sync: { target: "./missing-target.ts" } }),
    );

    const captured = run(["capture", "--transcript", transcript, "--summarizer", "heuristic", "--json"]);
    expect(captured.code).toBe(0);
    const [record] = JSON.parse(captured.stdout) as [ContextRecord];
    const [waiting] = JSON.parse(run(["review", "--json"]).stdout) as [{ code: string }];
    const approved = run(["approve", waiting.code]);
    expect(approved.stderr).toContain("sync: push failed");
    expect(approved.stdout).toContain("1 approved but not sent yet");

    const found = run(["search", "-p", "src/webhooks/retry.ts", "--json"], { cwd: repo });
    expect(found.code).toBe(0);
    expect(found.stderr).toContain("sync: pull failed");
    expect((JSON.parse(found.stdout) as { record: ContextRecord }[]).map((result) => result.record.id)).toEqual([record.id]);

    expect(run(["status"]).stdout).toContain("1 change(s) waiting to be pushed.");
    expect(run(["sync"]).code).toBe(1);
  });

  test("sync explains that no target is configured", () => {
    const { run } = sandbox();
    expect(run(["status"]).stdout).toContain("Sync: off (records stay on this machine).");
    const result = run(["sync"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("No sync target is configured");
  });

  test("init --dry-run writes nothing", () => {
    const { home, grapevineHome, run } = sandbox();
    mkdirSync(join(home, ".claude"));
    const result = run(["init", "--dry-run"]);
    expect(result.stdout).toContain("would update");
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
    expect(existsSync(join(grapevineHome, "grapevine.db"))).toBe(false);
  });
});
