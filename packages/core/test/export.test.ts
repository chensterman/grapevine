import { describe, expect, test } from "bun:test";
import { exportChat, formatChat } from "../src/export.ts";
import type { TranscriptTurn } from "../src/transcript.ts";

const GITHUB_TOKEN = `ghp_${"a1".repeat(20)}`;

const chatOf = (turns: TranscriptTurn[], redactPatterns?: string[]) =>
  exportChat({ transcript: { sessionId: "s1", turns, touchedPaths: [] }, agent: "test", redactPatterns });
const call = (input: unknown): TranscriptTurn => ({ role: "tool", text: "Tool()", tool: { kind: "call", name: "Tool", input } });
const output = (text: string): TranscriptTurn => ({ role: "tool", text: "result", tool: { kind: "output", name: "Tool", output: text } });

describe("exportChat", () => {
  test("keeps every turn whole, in order, with its kind and time", () => {
    const long = "line\n".repeat(5_000);
    const chat = chatOf([
      { role: "user", text: "Fix it", at: "2026-11-01T10:00:00.000Z" },
      call({ command: long }),
      output(long),
      { role: "assistant", text: "Fixed." },
    ]);
    expect(chat.turns.map((turn) => turn.kind)).toEqual(["prompt", "tool_call", "tool_output", "reply"]);
    expect(chat.turns[0]).toMatchObject({ text: "Fix it", at: "2026-11-01T10:00:00.000Z" });
    expect(JSON.parse(chat.turns[1]?.text ?? "")).toEqual({ command: long });
    expect(chat.turns[2]).toMatchObject({ name: "Tool", text: long });
    expect(chat).toMatchObject({ sessionKey: "test:s1", redactions: 0, counts: { prompt: 1, reply: 1, tool_call: 1, tool_output: 1 } });
  });

  test("redacts messages, arguments and output, and counts what it replaced", () => {
    const chat = chatOf(
      [
        { role: "user", text: `Use ${GITHUB_TOKEN}` },
        call({ edits: [{ contents: "DEBUG=1\nDB_PASSWORD=correcthorsebattery\n" }] }),
        output("customer acme-42"),
      ],
      ["acme-\\d+"],
    );
    const text = formatChat(chat);
    for (const secret of [GITHUB_TOKEN, "correcthorsebattery", "acme-42"]) expect(text).not.toContain(secret);
    expect(text).toContain("DEBUG=1");
    expect(chat.redactions).toBe(3);
  });

  test("redacts arguments named like a secret whatever their value", () => {
    const text = formatChat(chatOf([call({ user: "leon", password: "hunter", apiKey: "plain", max_tokens: 100 })]));
    expect(text).not.toContain("hunter");
    expect(text).not.toContain("plain");
    expect(text).toContain("leon");
    expect(text).toContain("100");
  });

  test("redacts secrets in output that is an escaped JSON string", () => {
    const inner = JSON.stringify({ env: "A=1\nDB_PASSWORD=correcthorsebattery", token: "abc123def456" });
    const text = formatChat(chatOf([output(JSON.stringify({ body: inner })), output(inner)]));
    expect(text).not.toContain("correcthorsebattery");
    expect(text).not.toContain("abc123def456");
  });

  test("redacts a private key whose end was cut off", () => {
    const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj".repeat(3);
    const text = formatChat(chatOf([output(`-----BEGIN PRIVATE KEY-----\n${body}\n${body}`)]));
    expect(text).not.toContain("MIIEvQ");
  });

  test("removes images", () => {
    const image = "iVBORw0KGgo".repeat(20);
    const chat = chatOf([
      { role: "user", text: `See data:image/png;base64,${image}` },
      call({ source: { type: "base64", media_type: "image/png", data: image } }),
    ]);
    expect(formatChat(chat)).not.toContain(image);
    expect(chat.turns[0]?.text).toBe("See [image removed]");
  });
});

describe("formatChat", () => {
  test("writes a header line and then one line per turn", () => {
    const lines = formatChat(chatOf([{ role: "user", text: "One\nTwo" }])).trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ schema: "grapevine.chat/v1", agent: "test", sessionId: "s1" });
    expect(JSON.parse(lines[0] ?? "").turns).toBeUndefined();
    expect(JSON.parse(lines[1] ?? "")).toEqual({ kind: "prompt", text: "One\nTwo" });
  });
});
