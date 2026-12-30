import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildShareBundle, writeShareBundle } from "../src/bundle.ts";
import { formatSharePreview } from "../src/format.ts";
import { parseAgentSummary } from "../src/summarize.ts";
import type { Transcript, TranscriptTurn } from "../src/transcript.ts";
import type { ContextRecord } from "../src/types.ts";
import { multiRepoWorkspace } from "./workspace.ts";

const SECRET = `ghp_${"a1".repeat(20)}`;

const call = (name: string, input: unknown): TranscriptTurn => ({ role: "tool", text: `${name}()`, tool: { kind: "call", name, input } });

function session(overrides: Partial<Transcript> = {}): Transcript {
  return {
    sessionId: "s1",
    startedAt: "2026-11-01T10:00:00.000Z",
    turns: [
      { role: "user", text: `Fix   the\nretries with ${SECRET}` },
      { role: "assistant", text: "Capped the backoff." },
    ],
    touchedPaths: [],
    ...overrides,
  };
}

describe("buildShareBundle", () => {
  test("describes each repo, and shows files outside the first repo by where they are", async () => {
    const dir = multiRepoWorkspace();
    const { manifest } = await buildShareBundle({
      agent: "test",
      cwd: dir,
      transcript: session({
        touchedPaths: [join(dir, "app", "src", "b.ts"), join(dir, "app", "src", "a.ts"), join(dir, "lib", "index.ts")],
        readPaths: [join(dir, "app", "src", "a.ts"), join(dir, "app", "README.md"), join(dir, "lib", "README.md"), join(homedir(), "nowhere", "notes.md")],
      }),
      summary: parseAgentSummary(
        JSON.stringify({
          task: "Cap retries",
          decisions: [
            { text: "Capped the backoff", paths: ["src/a.ts", join(dir, "lib", "index.ts"), "not/changed.ts"] },
            { text: "Capped the backoff again", turns: [1] },
          ],
        }),
      ),
    });
    expect(manifest.repos).toEqual([
      { repo: "github.com/acme/app", branch: "main", commit: expect.stringMatching(/^[0-9a-f]{40}$/), paths: ["src/a.ts", "src/b.ts"], readPaths: ["README.md"] },
      { repo: "github.com/acme/lib", branch: "main", commit: expect.stringMatching(/^[0-9a-f]{40}$/), paths: ["index.ts"], readPaths: ["README.md"] },
    ]);
    expect(manifest.inventory.files).toEqual(["README.md", "github.com/acme/lib/README.md", "src/a.ts", "~/nowhere/notes.md"]);
    // The second item cites a turn that does not support it.
    expect(manifest.summary?.decisions).toEqual([{ text: "Capped the backoff", paths: ["index.ts", "src/a.ts"] }]);
  });

  test("lists the pages and tools behind the chat", async () => {
    const root = mkdtempSync(join(tmpdir(), "grapevine-bundle-"));
    const { manifest } = await buildShareBundle({
      agent: "test",
      git: { root, repo: "github.com/acme/app", author: "dev", changedPaths: [] },
      transcript: session({
        turns: [
          { role: "user", text: "Look it up" },
          call("WebFetch", { url: "https://example.com/docs" }),
          call("Bash", { command: "curl -s 'https://example.com/api', https://dev:hunter22@example.com/x" }),
          call("Bash", { command: "ls" }),
          call("CallMcpTool", { server: "notes", toolName: "fetch", arguments: { id: "https://notes.example.com/p/1" } }),
          call("Write", { path: "a.md", contents: "See https://example.com/only-written" }),
        ],
      }),
    });
    expect(manifest.inventory.pages).toEqual([
      "https://dev:[REDACTED:url-credentials]@example.com/x",
      "https://example.com/api",
      "https://example.com/docs",
      "https://notes.example.com/p/1",
    ]);
    expect(manifest.inventory.tools).toEqual([
      { name: "Bash", calls: 2 },
      { name: "notes/fetch", calls: 1 },
      { name: "WebFetch", calls: 1 },
      { name: "Write", calls: 1 },
    ]);
  });

  test("redacts everything in both files, custom patterns included", async () => {
    const root = mkdtempSync(join(tmpdir(), "grapevine-bundle-"));
    const bundle = await buildShareBundle({
      agent: "test",
      redactPatterns: ["acme-customer-\\d+"],
      git: { root, repo: "github.com/acme/app", branch: "fix/acme-customer-7", author: "dev@acme.com", changedPaths: [] },
      transcript: session({
        touchedPaths: [join(root, "acme-customer-7.ts")],
        readPaths: [join(root, "acme-customer-8.ts")],
        turns: [
          { role: "user", text: `Fix acme-customer-7 with ${SECRET}` },
          call("Write", { contents: `key ${SECRET}`, password: "plain" }),
          call("acme-customer-9", { url: "https://example.com/acme-customer-7" }),
        ],
      }),
      summary: parseAgentSummary(JSON.stringify({ task: `Fix ${SECRET}`, pending: [{ text: "Fix acme-customer-7" }] })),
    });
    for (const text of [bundle.chat, bundle.manifestText]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toMatch(/acme-customer-\d/);
      expect(text).not.toContain("plain");
    }
    // Who shares a session is for the receiver to establish, not for the bundle to claim.
    expect(bundle.manifestText).not.toContain("dev@acme.com");
    expect(bundle.manifest.firstPrompt).toBe("Fix [REDACTED:custom-1] with [REDACTED:github-token]");
  });

  test("gives the same approval for the same session and a new one when anything changes", async () => {
    const root = mkdtempSync(join(tmpdir(), "grapevine-bundle-"));
    const git = { root, repo: "github.com/acme/app", author: "dev", changedPaths: [] };
    const first = await buildShareBundle({ agent: "test", git, transcript: session() });
    expect((await buildShareBundle({ agent: "test", git, transcript: session() })).approval).toBe(first.approval);
    expect(first.manifest.summary).toEqual({
      task: "Fix   the",
      decisions: [],
      deadEnds: [],
      openQuestions: [],
      pending: [],
      status: "in_progress",
    });

    const longer = session({ turns: [...session().turns, { role: "user", text: "Thanks" }] });
    const summary = parseAgentSummary(JSON.stringify({ task: "Other" }));
    const approvals = [
      first,
      await buildShareBundle({ agent: "test", git, transcript: longer }),
      await buildShareBundle({ agent: "test", git, transcript: session(), summary }),
    ].map((bundle) => bundle.approval);
    expect(new Set(approvals).size).toBe(3);
  });

  test("keeps a huge manifest under 1 MB, cuts changed files last, and says what it left out", async () => {
    const root = mkdtempSync(join(tmpdir(), "grapevine-bundle-"));
    const git = { root, repo: "github.com/acme/app", author: "dev", changedPaths: [] };
    const paths = (kind: string, length: number) => Array.from({ length }, (_, index) => join(root, kind, "x".repeat(200), "x".repeat(200), `${index}.ts`));
    const build = async (changed: number, read: number) => {
      const turns = [...session().turns, call("WebFetch", { url: `https://example.com/${"y".repeat(1_500_000)}` }), call("WebFetch", { url: "https://example.com/docs" })];
      const transcript = session({ turns, touchedPaths: paths("changed", changed), readPaths: paths("read", read) });
      const bundle = await buildShareBundle({ agent: "test", git, transcript });
      expect(Buffer.byteLength(bundle.manifestText)).toBeLessThanOrEqual(1_000_000);
      expect(Buffer.byteLength(bundle.manifestText)).toBeGreaterThan(900_000);
      return { ...bundle.manifest, text: formatSharePreview(bundle.manifest, { dir: "/out", approval: bundle.approval }) };
    };

    const reader = await build(300, 3000);
    expect(reader.repos[0]?.paths).toHaveLength(300);
    expect(reader.inventory.files.length + reader.omitted!.files!).toBe(3000);
    expect(reader.repos[0]!.readPaths.length + reader.omitted!.readPaths!).toBe(3000);
    expect(reader.inventory.pages).toEqual(["https://example.com/docs"]);
    expect(reader.omitted).not.toHaveProperty("paths");
    expect(reader.text).toContain(`${reader.omitted!.files} files the agent opened, 1 pages the agent opened`);

    const writer = await build(3000, 10);
    expect(writer.repos[0]!.paths.length + writer.omitted!.paths!).toBe(3000);
    expect(writer.text).toContain(`${writer.omitted!.paths} changed files`);
    expect(writer.text).toContain("can't be found by the changed files");
    // Git can report a changed file that no turn names, so the preview must not promise that the chat has it.
    expect(writer.text).toContain("The chat may still mention them.");
  });

  test("uses an earlier record to place files whose checkout is gone", async () => {
    const dir = multiRepoWorkspace();
    const prior: ContextRecord = {
      id: "r1",
      sessionKey: "test:s1",
      repo: "github.com/acme/app",
      branch: "fix",
      author: "dev",
      agent: "test",
      updatedAt: "2026-11-01T00:00:00.000Z",
      task: "Fix",
      paths: ["src/b.ts"],
      decisions: [],
      deadEnds: [],
      openQuestions: [],
      pending: [],
      status: "done",
    };
    const { manifest } = await buildShareBundle({
      agent: "test",
      cwd: dir,
      existing: [prior],
      transcript: session({ touchedPaths: [join(dir, ".worktrees", "gone", "src", "b.ts")] }),
    });
    expect(manifest.repos).toEqual([{ repo: "github.com/acme/app", branch: "fix", paths: ["src/b.ts"], readPaths: [] }]);
  });
});

describe("writeShareBundle", () => {
  test("replaces an earlier bundle without following a link", async () => {
    const root = mkdtempSync(join(tmpdir(), "grapevine-bundle-"));
    const git = { root, repo: "github.com/acme/app", author: "dev", changedPaths: [] };
    const bundle = await buildShareBundle({ agent: "test", git, transcript: session() });
    const out = join(root, "out");
    writeShareBundle(out, bundle);
    const victim = join(root, "victim");
    writeFileSync(victim, "keep");
    const linked = join(root, "linked");
    writeShareBundle(linked, bundle);
    Bun.spawnSync(["rm", join(linked, "chat.jsonl")]);
    symlinkSync(victim, join(linked, "chat.jsonl"));
    writeShareBundle(linked, bundle);
    expect(readFileSync(victim, "utf8")).toBe("keep");
    expect(readFileSync(join(linked, "chat.jsonl"), "utf8")).toBe(bundle.chat);
    expect(readdirSync(linked).sort()).toEqual(["chat.jsonl", "manifest.json"]);
    expect(statSync(join(linked, "chat.jsonl")).mode & 0o777).toBe(0o600);
  });
});

describe("formatSharePreview", () => {
  test("strips terminal escapes and says where the rest of a long list is", async () => {
    const root = mkdtempSync(join(tmpdir(), "grapevine-bundle-"));
    const { manifest, approval } = await buildShareBundle({
      agent: "test",
      git: { root, repo: "github.com/acme/app", author: "dev", changedPaths: [] },
      transcript: session({
        turns: [{ role: "user", text: "Fix \u001b[2Kit \u202eplease" }],
        readPaths: Array.from({ length: 45 }, (_, index) => join(root, `${index}.ts`)),
      }),
    });
    const text = formatSharePreview(manifest, { dir: "/out", approval, ranCommands: true });
    expect(text).not.toMatch(/[\u001b\u202e]/);
    expect(text).toContain("Files the agent opened (45):");
    expect(text).toContain("and 5 more in /out/manifest.json");
    expect(text).toContain("may not be listed here");
  });
});
