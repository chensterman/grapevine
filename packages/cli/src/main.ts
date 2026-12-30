#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import * as claudeCode from "@chensterman/grapevine-adapter-claude-code";
import * as codex from "@chensterman/grapevine-adapter-codex";
import * as cursor from "@chensterman/grapevine-adapter-cursor";
import * as devin from "@chensterman/grapevine-adapter-devin";
import {
  AGENT_SUMMARY_SHAPE,
  ALL_REPOS,
  agentSummarizer,
  approveRecord,
  buildShareBundle,
  capture,
  changedSinceIn,
  configPath,
  createSummarizer,
  DEFAULT_PULL_INTERVAL_MINUTES,
  describeSummarizer,
  type ContextRecord,
  exportChat,
  formatChat,
  formatRecord,
  formatResults,
  formatSharedRecord,
  formatSharePreview,
  type GrapevineConfig,
  grapevineHome,
  heuristicSummarizer,
  KEY_ENV,
  type KeyProvider,
  type KeySources,
  lastPulledAt,
  loadConfig,
  loadCredentials,
  loadSyncTarget,
  parseAgentSummary,
  pull,
  pullIfStale,
  push,
  queuedChanges,
  queueWrites,
  relativeTime,
  resolveScope,
  resolveSummarizer,
  saveCredential,
  type Store,
  type Summarizer,
  type SummarizerProvider,
  type SyncOptions,
  type SyncTarget,
  searchScope,
  storePath,
  syncDir,
  type Transcript,
  VERSION,
  type WaitingRecord,
  waitingForApproval,
  writeShareBundle,
} from "@chensterman/grapevine-core";
import { runStdioServer } from "@chensterman/grapevine-mcp";
import { openSqliteStore } from "@chensterman/grapevine-store-sqlite";
import { detectAgents, install, RULES_SNIPPET, uninstall } from "./install.ts";
import { isTemporaryInstall, selfCommand, shellCommand } from "./self.ts";

const USAGE = `grapevine ${VERSION} — passive, path-indexed team memory for coding agents

Usage:
  grapevine init [--dry-run] [--claude-code] [--cursor] [--codex] [--devin]
      Install capture hooks and register the MCP server. Detects installed agents by default.
  grapevine uninstall [--dry-run]
      Remove hooks and MCP registration. Keeps your records.
  grapevine search [text...] [-p <path>]... [--repo <id> | --all-repos] [-n <limit>] [--json]
      Find records by path and/or text, scoped to the current repo by default.
  grapevine recent [--repo <id> | --all-repos] [-n <limit>] [--json]
      List the most recent sessions.
  grapevine capture <session> [--cwd <dir>] [--summarizer <provider> | --summary <file>] [--json]
      Summarize and store one session now, whether or not it was shared in-session.
  grapevine export <session> [--out <file>]
      Write one session's full chat, tool output included, to a local file with secrets redacted. Sends nothing.
  grapevine preview <session> [--summary <file>] [--cwd <dir>] [--out <dir>] [--json]
      Write the full redacted chat and a manifest that describes it to a private folder, and show what is in them.
      Sends nothing. --json prints the folder, the manifest, and a hash of both files to approve.
  grapevine review [--json]
      Show each record waiting to go to the sync target, exactly as it would be sent, and ask whether to send it.
  grapevine approve <code>...
      Send the waiting records with these codes, as shown by review. For an agent to run after its user says yes.
  grapevine sync [--push] [--pull]
      Send this machine's approved records to the team's sync target and fetch teammates' records. Both by default.
  grapevine status
      Show the capture mode, which summarizer captures will use, and the sync target.
  grapevine key set|remove anthropic|openai
      Save a model API key for grapevine only (read from a hidden prompt or stdin), or remove it.
  grapevine hook claude-code|cursor|codex|devin
      Agent hook entry point. Reads hook JSON on stdin and captures shared sessions in the background.
  grapevine mcp
      Run the MCP server on stdio.

<session> is one of:
  --transcript <file> [--agent claude-code|cursor|codex]
  --session <id> [--agent claude-code|cursor|codex|devin]

--summary <file> is a summary written by your own coding agent, so no model is called:
${AGENT_SUMMARY_SHAPE}

Environment:
  GRAPEVINE_HOME                Config, database, logs, and saved keys (default ~/.grapevine)
  GRAPEVINE_ANTHROPIC_API_KEY   Enables the Anthropic summarizer when provider is "auto"
  GRAPEVINE_OPENAI_API_KEY      Enables the OpenAI-compatible summarizer when provider is "auto"
`;

const PROVIDERS: SummarizerProvider[] = ["auto", "anthropic", "openai-compatible", "heuristic"];

interface HookInput {
  session_id: string;
  transcript_path: string;
  cwd?: string;
  hook_event_name?: string;
}

interface Agent {
  /** Reads one session from where the agent keeps it: a transcript file, or a store that holds every session. */
  loadTranscript: (source: string, sessionId: string) => Transcript;
  /** Where the agent keeps sessions, when that is one place rather than a file per session. */
  sessionStore?: () => string;
  /** Finds a session's transcript file, when the agent keeps a file per session. */
  findTranscript?: (sessionId: string) => string | undefined;
  parseHookInput: (raw: string) => HookInput | null;
  sessionEndEvent: string;
}

const fromFile =
  (parse: (jsonl: string, sessionId: string) => Transcript): Agent["loadTranscript"] =>
  (path, sessionId) =>
    parse(readFileSync(path, "utf8"), sessionId);

const AGENTS: Record<string, Agent> = {
  [claudeCode.AGENT]: {
    loadTranscript: fromFile(claudeCode.parseClaudeTranscript),
    findTranscript: claudeCode.findTranscript,
    parseHookInput: claudeCode.parseHookInput,
    sessionEndEvent: "SessionEnd",
  },
  [cursor.AGENT]: {
    loadTranscript: fromFile(cursor.parseCursorTranscript),
    findTranscript: cursor.findTranscript,
    parseHookInput: cursor.parseHookInput,
    sessionEndEvent: "sessionEnd",
  },
  [codex.AGENT]: {
    loadTranscript: fromFile(codex.parseCodexTranscript),
    findTranscript: codex.findTranscript,
    parseHookInput: codex.parseHookInput,
    sessionEndEvent: "SessionEnd",
  },
  [devin.AGENT]: {
    loadTranscript: devin.loadDevinTranscript,
    sessionStore: devin.sessionsDbPath,
    parseHookInput: devin.parseHookInput,
    sessionEndEvent: "SessionEnd",
  },
};

function agentFor(id: string | undefined): Agent {
  const agent = id ? AGENTS[id] : undefined;
  if (!agent) throw new Error(`Unsupported agent "${id ?? ""}". Supported: ${Object.keys(AGENTS).join(", ")}`);
  return agent;
}

interface Context {
  home: string;
  config: GrapevineConfig;
}

function openStore(ctx: Context): Store {
  return openSqliteStore(storePath(ctx.config, ctx.home));
}

function log(message: string): void {
  console.error(`[${new Date().toISOString()}] ${message}`);
}

/** For this machine's own captures: with a sync target, each record written or deleted is also queued for it. */
function ownStore(ctx: Context, store: Store): Store {
  return ctx.config.sync ? queueWrites(store, syncDir(ctx.home)) : store;
}

const noTarget = (ctx: Context) => new Error(`No sync target is configured. Set "sync" in ${configPath(ctx.home)}.`);

let loadedTarget: Promise<SyncTarget> | undefined;

async function syncOptions(ctx: Context, store: Store): Promise<SyncOptions> {
  if (!ctx.config.sync) throw noTarget(ctx);
  loadedTarget ??= loadSyncTarget(ctx.config.sync, ctx.home);
  return { target: await loadedTarget, store, dir: syncDir(ctx.home), onWarning: log };
}

/** Sends this machine's approved changes to the team. Never throws: what fails stays queued for the next push. */
async function pushQueued(ctx: Context, store: Store): Promise<void> {
  if (!ctx.config.sync) return;
  try {
    const dir = syncDir(ctx.home);
    const waiting = await waitingForApproval(store, dir);
    if (waiting.length) log(`${waiting.length} record(s) stay on this machine until you approve them: ${ownCommand("review")}`);
    if (queuedChanges(dir).length > waiting.length) await push(await syncOptions(ctx, store));
  } catch (error) {
    log(`sync: push failed: ${String(error)}`);
  }
}

/** How the user runs a grapevine command, which works without `grapevine` on their PATH. */
const ownCommand = (...args: string[]) => shellCommand([...selfCommand(), ...args]);

/** How long an agent's lookup waits for teammates' records before answering from what is already local. */
const LOOKUP_WAIT_MS = 4000;

let refreshing: Promise<void> | undefined;

/**
 * Fetches teammates' records before a lookup when the last pull is old. Never throws: a lookup answers
 * from what is already local. With `waitMs` it stops waiting after that long and the pull finishes in
 * the background, which suits a long-running server.
 */
async function refreshFromTeam(ctx: Context, store: Store, waitMs?: number): Promise<void> {
  const { sync } = ctx.config;
  if (!sync) return;
  refreshing ??= (async () => {
    try {
      const maxAgeMs = (sync.pullIntervalMinutes ?? DEFAULT_PULL_INTERVAL_MINUTES) * 60_000;
      await pullIfStale({ ...(await syncOptions(ctx, store)), maxAgeMs });
    } catch (error) {
      log(`sync: pull failed: ${String(error)}`);
    } finally {
      refreshing = undefined;
    }
  })();
  await (waitMs === undefined ? refreshing : Promise.race([refreshing, Bun.sleep(waitMs)]));
}

/** Runs another grapevine command detached from this process, with its output appended to a log file. */
function runInBackground(args: string[], logFile: string): void {
  const [command, ...prefix] = selfCommand();
  const out = openSync(logFile, "a");
  spawn(command!, [...prefix, ...args], { detached: true, stdio: ["ignore", out, out], env: process.env }).unref();
}

function logHookFailure(home: string, error: unknown): void {
  const line = `[${new Date().toISOString()}] hook failed: ${String(error)}\n`;
  try {
    const logDir = join(home, "logs");
    mkdirSync(logDir, { recursive: true });
    appendFileSync(join(logDir, "hook.log"), line);
  } catch {
    process.stderr.write(line);
  }
}

function keySources(ctx: Context): KeySources {
  return { env: process.env, credentials: loadCredentials(ctx.home) };
}

function summarizerStatus(ctx: Context): string {
  return describeSummarizer(resolveSummarizer(ctx.config.summarizer, keySources(ctx)), ctx.home, ownCommand());
}

function summarizerFor(ctx: Context, override?: string): Summarizer {
  if (override && !PROVIDERS.includes(override as SummarizerProvider)) {
    throw new Error(`Unknown summarizer "${override}". Use one of: ${PROVIDERS.join(", ")}`);
  }
  const config = override ? { ...ctx.config.summarizer, provider: override as SummarizerProvider } : ctx.config.summarizer;
  try {
    return createSummarizer(config, keySources(ctx));
  } catch (error) {
    log(`${(error as Error).message}; falling back to heuristic summaries`);
    return heuristicSummarizer();
  }
}

function scopeOf(cwd: string, values: { repo?: string; "all-repos"?: boolean; path?: string[] }) {
  return resolveScope({
    cwd,
    repo: values["all-repos"] ? ALL_REPOS : values.repo,
    paths: (values.path ?? []).map((path) => resolve(cwd, path)),
  });
}

/** Loads the session named by `--agent`, `--transcript`, and `--session`. */
function loadSession(command: string, values: { agent: string; transcript?: string; session?: string }) {
  const agent = agentFor(values.agent);
  const { session } = values;
  if (agent.sessionStore && !session) throw new Error(`${command} --agent ${values.agent} needs --session <id>`);
  // The id becomes part of a file name, so one that could name another folder finds nothing.
  const find = (id: string) => (/^[\w-][\w.-]*$/.test(id) ? agent.findTranscript?.(id) : undefined);
  const source = values.transcript ?? agent.sessionStore?.() ?? (session && find(session));
  if (!source) {
    throw new Error(
      session
        ? `No ${values.agent} session "${session}" on this machine. If another agent ran it, pass --agent.`
        : `${command} needs --transcript <file> or --session <id>`,
    );
  }
  const path = resolve(source);
  const transcript = agent.loadTranscript(path, session ?? basename(path, ".jsonl"));
  // An exported chat leaves blank turns out, so they are dropped here too: a summary cites turns by number.
  return { path, transcript: { ...transcript, turns: transcript.turns.filter((turn) => turn.text.trim()) } };
}

/** The name an exported session gets under `exports/`. */
const exportName = (agent: string, sessionId: string) => `${agent}-${sessionId.replace(/[^A-Za-z0-9._-]/g, "-")}`;

const noPrompts = (path: string) => new Error(`No user messages in ${path}. If another agent wrote it, pass --agent.`);

function commandExport(ctx: Context, args: string[]): void {
  const { values } = parseArgs({
    args,
    options: {
      transcript: { type: "string" },
      session: { type: "string" },
      agent: { type: "string", default: claudeCode.AGENT },
      out: { type: "string" },
    },
  });
  const { path, transcript } = loadSession("export", values);
  const chat = exportChat({ transcript, agent: values.agent, redactPatterns: ctx.config.redact.patterns });
  if (chat.counts.prompt === 0) throw noPrompts(path);
  const out = resolve(values.out ?? join(ctx.home, "exports", `${exportName(values.agent, transcript.sessionId)}.jsonl`));
  mkdirSync(dirname(out), { recursive: true });
  // A chat holds more than any one secret pattern can catch, so only its owner may read the copy.
  writeFileSync(out, formatChat(chat), { mode: 0o600 });
  chmodSync(out, 0o600);
  const { prompt, reply, tool_call, tool_output } = chat.counts;
  console.log(`Wrote ${out}`);
  console.log(
    `${prompt} prompt(s), ${reply} repl${reply === 1 ? "y" : "ies"}, ${tool_call} tool call(s), ${tool_output} tool output(s). ` +
      `${chat.redactions} secret(s) redacted. Nothing was sent.`,
  );
}

async function commandPreview(ctx: Context, args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      transcript: { type: "string" },
      session: { type: "string" },
      agent: { type: "string", default: claudeCode.AGENT },
      summary: { type: "string" },
      cwd: { type: "string" },
      out: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const { path, transcript } = loadSession("preview", values);
  const summary = values.summary ? parseAgentSummary(readFileSync(values.summary, "utf8")) : undefined;
  let existing: ContextRecord[] = [];
  if (existsSync(storePath(ctx.config, ctx.home))) {
    const store = openStore(ctx);
    try {
      existing = await store.listBySession(`${values.agent}:${transcript.sessionId}`);
    } finally {
      store.close();
    }
  }
  const bundle = await buildShareBundle({
    transcript,
    agent: values.agent,
    cwd: values.cwd,
    summary,
    existing,
    redactPatterns: ctx.config.redact.patterns,
    onWarning: log,
  });
  const { manifest, approval } = bundle;
  if (manifest.counts.prompt === 0) throw noPrompts(path);
  const dir = resolve(values.out ?? join(ctx.home, "exports", exportName(values.agent, transcript.sessionId)));
  writeShareBundle(dir, bundle);
  if (values.json) console.log(JSON.stringify({ dir, manifest, approval }, null, 2));
  else console.log(formatSharePreview(manifest, { dir, approval, ranCommands: transcript.ranCommands }));
}

async function commandCapture(ctx: Context, args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      transcript: { type: "string" },
      session: { type: "string" },
      agent: { type: "string", default: claudeCode.AGENT },
      cwd: { type: "string" },
      summarizer: { type: "string" },
      summary: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  if (values.summary && values.summarizer) throw new Error("Pass --summary or --summarizer, not both");
  const { path: transcriptPath, transcript } = loadSession("capture", values);
  const summarizer = values.summary
    ? agentSummarizer(parseAgentSummary(readFileSync(values.summary, "utf8")))
    : summarizerFor(ctx, values.summarizer);
  const store = openStore(ctx);
  try {
    const records = await capture({
      transcript,
      agent: values.agent,
      store: ownStore(ctx, store),
      summarizer,
      cwd: values.cwd ?? transcript.cwd,
      redactPatterns: ctx.config.redact.patterns,
      transcriptRef: transcriptPath,
      detectPr: ctx.config.capture.detectPr,
      issuePattern: ctx.config.capture.issuePattern,
      onWarning: log,
    });
    if (records.length === 0) {
      log(`skipped ${transcriptPath}: no user messages`);
      return;
    }
    if (values.json) console.log(JSON.stringify(records, null, 2));
    else {
      for (const record of records) {
        log(`captured ${record.id} in ${record.repo} with ${summarizer.name}: ${record.task}`);
      }
    }
    await pushQueued(ctx, store);
  } finally {
    store.close();
  }
}

async function commandHook(ctx: Context, args: string[]): Promise<void> {
  const agentId = args[0];
  const agent = agentFor(agentId);
  const input = agent.parseHookInput(await Bun.stdin.text());
  if (!input) return;

  const stateDir = join(ctx.home, "state");
  const logDir = join(ctx.home, "logs");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  const key = createHash("sha256").update(`${agentId}:${input.session_id}`).digest("hex").slice(0, 24);
  const stateFile = join(stateDir, `${key}.json`);
  const state = existsSync(stateFile)
    ? (JSON.parse(readFileSync(stateFile, "utf8")) as { lastCaptureAt?: number; shared?: boolean })
    : {};

  // The agent opts a session in or out by calling share_session / stop_sharing; the latest call wins.
  const { shareRequest, sessionId, cwd } = agent.loadTranscript(input.transcript_path, input.session_id);
  if (shareRequest === "stop") {
    if (state.shared !== false) {
      const store = openStore(ctx);
      try {
        await ownStore(ctx, store).deleteBySession(`${agentId}:${sessionId}`);
      } finally {
        store.close();
      }
      writeFileSync(stateFile, JSON.stringify({ shared: false }));
      // The hook has seconds to run, so the removal reaches the team from a background push.
      if (ctx.config.sync) runInBackground(["sync", "--push"], join(logDir, "sync.log"));
    }
    return;
  }
  if (ctx.config.capture.mode !== "always" && shareRequest !== "share") return;

  const isSessionEnd = input.hook_event_name === agent.sessionEndEvent;
  const lastCaptureAt = state.lastCaptureAt ?? 0;
  if (!isSessionEnd && Date.now() - lastCaptureAt < ctx.config.capture.minIntervalMinutes * 60_000) return;
  writeFileSync(stateFile, JSON.stringify({ lastCaptureAt: Date.now(), shared: true }));

  runInBackground(
    [
      "capture",
      "--agent",
      agentId!,
      "--transcript",
      input.transcript_path,
      "--session",
      input.session_id,
      "--cwd",
      input.cwd ?? cwd ?? process.cwd(),
    ],
    join(logDir, "capture.log"),
  );
}

async function commandSearch(ctx: Context, args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      path: { type: "string", short: "p", multiple: true },
      repo: { type: "string" },
      "all-repos": { type: "boolean", default: false },
      limit: { type: "string", short: "n", default: "5" },
      json: { type: "boolean", default: false },
    },
  });
  const scope = scopeOf(process.cwd(), values);
  const store = openStore(ctx);
  try {
    await refreshFromTeam(ctx, store);
    const results = await searchScope(store, scope, { text: positionals.join(" "), limit: Number(values.limit) });
    if (values.json) console.log(JSON.stringify(results, null, 2));
    else {
      console.log(
        results.length ? formatResults(results, { changedSince: changedSinceIn(scope.checkouts) }) : "No matching records.",
      );
    }
  } finally {
    store.close();
  }
}

async function commandRecent(ctx: Context, args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      repo: { type: "string" },
      "all-repos": { type: "boolean", default: false },
      limit: { type: "string", short: "n", default: "10" },
      json: { type: "boolean", default: false },
    },
  });
  const scope = scopeOf(process.cwd(), values);
  const store = openStore(ctx);
  try {
    await refreshFromTeam(ctx, store);
    const records = await store.recent({ repos: scope.repos, limit: Number(values.limit) });
    const changedSince = changedSinceIn(scope.checkouts);
    if (values.json) console.log(JSON.stringify(records, null, 2));
    else {
      console.log(
        records.length
          ? records.map((record) => formatRecord(record, { changedSince })).join("\n\n")
          : "No sessions recorded yet.",
      );
    }
  } finally {
    store.close();
  }
}

const APPROVAL_CODE_CHARS = 16;

const approvalCode = ({ version }: WaitingRecord) => version.slice(0, APPROVAL_CODE_CHARS);

/** Marks the records approved and sends them. One that cannot be sent now goes out with a later push. */
async function sendApproved(ctx: Context, store: Store, approved: WaitingRecord[]): Promise<void> {
  const dir = syncDir(ctx.home);
  for (const waiting of approved) approveRecord(dir, waiting);
  await pushQueued(ctx, store);
  const queued = new Set(queuedChanges(dir).map((change) => change.id));
  const unsent = approved.filter(({ record }) => queued.has(record.id)).length;
  console.log(`Sent ${approved.length - unsent} record(s).${unsent ? ` ${unsent} approved but not sent yet; they go out with the next push.` : ""}`);
}

async function commandReview(ctx: Context, args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { json: { type: "boolean", default: false } } });
  if (!ctx.config.sync) throw noTarget(ctx);
  const store = openStore(ctx);
  try {
    const waiting = await waitingForApproval(store, syncDir(ctx.home));
    if (values.json) {
      console.log(JSON.stringify(waiting.map((entry) => ({ code: approvalCode(entry), record: entry.record })), null, 2));
      return;
    }
    if (waiting.length === 0) {
      console.log("Nothing is waiting for your approval.");
      return;
    }
    const approved: WaitingRecord[] = [];
    for (const entry of waiting) {
      console.log(`${formatSharedRecord(entry.record)}\n`);
      if (!process.stdin.isTTY) console.log(`To send it: ${ownCommand("approve", approvalCode(entry))}\n`);
      else if (confirm(`Send this to ${ctx.config.sync.target}?`)) approved.push(entry);
    }
    if (approved.length) await sendApproved(ctx, store, approved);
    else console.log("Nothing was sent.");
  } finally {
    store.close();
  }
}

async function commandApprove(ctx: Context, args: string[]): Promise<void> {
  const { positionals: codes } = parseArgs({ args, allowPositionals: true, options: {} });
  if (codes.length === 0) throw new Error("approve needs the code of a record, as shown by grapevine review");
  if (!ctx.config.sync) throw noTarget(ctx);
  const store = openStore(ctx);
  try {
    const waiting = await waitingForApproval(store, syncDir(ctx.home));
    const approved = [...new Set(codes)].map((code) => {
      const entry = waiting.find((candidate) => approvalCode(candidate) === code);
      if (!entry) throw new Error(`No waiting record has code "${code}". It may have changed since, so run grapevine review again.`);
      return entry;
    });
    await sendApproved(ctx, store, approved);
  } finally {
    store.close();
  }
}

async function commandStatus(ctx: Context): Promise<void> {
  const { mode } = ctx.config.capture;
  console.log(
    mode === "always"
      ? "Capture: always (every session is summarized)."
      : "Capture: opt-in (only sessions where the user asks the agent to share them).",
  );
  console.log(summarizerStatus(ctx));
  console.log(await syncStatus(ctx));
}

async function recordsWaiting(ctx: Context): Promise<WaitingRecord[]> {
  const dir = syncDir(ctx.home);
  if (!queuedChanges(dir).some((change) => change.op === "put")) return [];
  const store = openStore(ctx);
  try {
    return await waitingForApproval(store, dir);
  } finally {
    store.close();
  }
}

async function syncStatus(ctx: Context): Promise<string> {
  if (!ctx.config.sync) return "Sync: off (records stay on this machine).";
  const dir = syncDir(ctx.home);
  const queued = queuedChanges(dir);
  const unapproved = (await recordsWaiting(ctx)).length;
  const failing = queued.find((change) => change.error);
  const pulledAt = lastPulledAt(dir);
  return [
    `Sync: ${ctx.config.sync.target}.`,
    ...(unapproved ? [`${unapproved} record(s) waiting for your approval: ${ownCommand("review")}.`] : []),
    `${queued.length - unapproved} change(s) waiting to be pushed${failing ? ` (last error: ${failing.error})` : ""}.`,
    pulledAt ? `Last pull ${relativeTime(pulledAt)}.` : "Nothing pulled yet.",
  ].join(" ");
}

async function commandSync(ctx: Context, args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { push: { type: "boolean" }, pull: { type: "boolean" } } });
  const both = !values.push && !values.pull;
  const retried = (failed: number) => (failed ? `, ${failed} failed and will be tried again` : "");
  const store = openStore(ctx);
  try {
    const options = await syncOptions(ctx, store);
    if (both || values.push) {
      const sent = await push(options);
      const waiting = sent.waiting ? `, ${sent.waiting} waiting for your approval (${ownCommand("review")})` : "";
      console.log(`Pushed ${sent.put}, removed ${sent.removed}${retried(sent.failed)}${waiting}.`);
    }
    if (both || values.pull) {
      const got = await pull(options);
      console.log(`Pulled ${got.fetched} new or changed, removed ${got.removed}${retried(got.failed)}.`);
    }
  } finally {
    store.close();
  }
}

/** Reads a secret from a hidden terminal prompt, or from stdin when piped. */
async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) return (await Bun.stdin.text()).trim();
  process.stderr.write(prompt);
  spawnSync("stty", ["-echo"], { stdio: "inherit" });
  try {
    for await (const line of console) return line.trim();
    return "";
  } finally {
    spawnSync("stty", ["echo"], { stdio: "inherit" });
    process.stderr.write("\n");
  }
}

async function commandKey(ctx: Context, args: string[]): Promise<void> {
  const [action, provider] = args;
  if ((action !== "set" && action !== "remove") || (provider !== "anthropic" && provider !== "openai")) {
    throw new Error("Usage: grapevine key set|remove anthropic|openai");
  }
  if (action === "remove") {
    saveCredential(ctx.home, provider, undefined);
    console.log(`Removed the saved ${provider} key.`);
    return;
  }
  const key = await readSecret(`Paste your ${provider} API key for grapevine (input is hidden): `);
  if (!key) throw new Error("No key entered.");
  saveCredential(ctx.home, provider as KeyProvider, key);
  console.log(`Saved the ${provider} key for grapevine ($${KEY_ENV[provider]} takes precedence if set).`);
  console.log(summarizerStatus(ctx));
}

function agentFlags(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      "dry-run": { type: "boolean", default: false },
      "claude-code": { type: "boolean" },
      cursor: { type: "boolean" },
      codex: { type: "boolean" },
      devin: { type: "boolean" },
    },
  });
  const explicit = [values["claude-code"], values.cursor, values.codex, values.devin].some((flag) => flag !== undefined);
  const detected = detectAgents();
  return {
    dryRun: values["dry-run"],
    claudeCode: explicit ? Boolean(values["claude-code"]) : detected.claudeCode,
    cursor: explicit ? Boolean(values.cursor) : detected.cursor,
    codex: explicit ? Boolean(values.codex) : detected.codex,
    devin: explicit ? Boolean(values.devin) : detected.devin,
  };
}

function runAgentCli(cli: string, args: string[]): string {
  if (!Bun.which(cli)) return `${cli} CLI not found; register manually with: ${cli} ${shellCommand(args)}`;
  const result = spawnSync(cli, args, { encoding: "utf8" });
  return (result.stdout || result.stderr || "").trim() || `ran: ${cli} ${shellCommand(args)}`;
}

function commandInit(ctx: Context, args: string[]): void {
  const flags = agentFlags(args);
  if (isTemporaryInstall(selfCommand())) {
    throw new Error("this copy is in a temporary folder that will be deleted, and hooks would point at it. Install it first with: bun add -g <package or tarball>");
  }
  if (!flags.claudeCode && !flags.cursor && !flags.codex && !flags.devin) {
    console.log("No supported agents detected. Pass --claude-code, --cursor, --codex, or --devin.");
  }
  install({
    home: ctx.home,
    self: selfCommand(),
    ...flags,
    registerClaudeMcp: (command) => {
      spawnSync("claude", ["mcp", "remove", "--scope", "user", "grapevine"], { encoding: "utf8" });
      return runAgentCli("claude", ["mcp", "add", "--scope", "user", "grapevine", "--", ...command]);
    },
    registerCodexMcp: (command) => {
      spawnSync("codex", ["mcp", "remove", "grapevine"], { encoding: "utf8" });
      return runAgentCli("codex", ["mcp", "add", "grapevine", "--", ...command]);
    },
    log: (line) => console.log(line),
  });
  console.log(`\nAdd this to your AGENTS.md / CLAUDE.md / Cursor rules so agents use it:\n\n${RULES_SNIPPET}\n`);
}

function commandUninstall(ctx: Context, args: string[]): void {
  uninstall({
    home: ctx.home,
    ...agentFlags(args),
    unregisterClaudeMcp: () => runAgentCli("claude", ["mcp", "remove", "--scope", "user", "grapevine"]),
    unregisterCodexMcp: () => runAgentCli("codex", ["mcp", "remove", "grapevine"]),
    log: (line) => console.log(line),
  });
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    console.log(USAGE);
    return 0;
  }
  if (command === "--version" || command === "-v") {
    console.log(VERSION);
    return 0;
  }

  const home = grapevineHome();
  if (command === "hook") {
    // Hooks must never break the agent session, so failures are logged and swallowed.
    try {
      await commandHook({ home, config: loadConfig(home) }, args);
    } catch (error) {
      logHookFailure(home, error);
    }
    return 0;
  }
  const ctx: Context = { home, config: loadConfig(home) };
  switch (command) {
    case "init":
      commandInit(ctx, args);
      return 0;
    case "uninstall":
      commandUninstall(ctx, args);
      return 0;
    case "capture":
      await commandCapture(ctx, args);
      return 0;
    case "export":
      commandExport(ctx, args);
      return 0;
    case "preview":
      await commandPreview(ctx, args);
      return 0;
    case "search":
      await commandSearch(ctx, args);
      return 0;
    case "recent":
      await commandRecent(ctx, args);
      return 0;
    case "sync":
      await commandSync(ctx, args);
      return 0;
    case "status":
      await commandStatus(ctx);
      return 0;
    case "review":
      await commandReview(ctx, args);
      return 0;
    case "approve":
      await commandApprove(ctx, args);
      return 0;
    case "key":
      await commandKey(ctx, args);
      return 0;
    case "mcp": {
      const store = openStore(ctx);
      await runStdioServer({
        store,
        summarizerStatus: () => summarizerStatus({ home, config: loadConfig(home) }),
        shareNote: () =>
          loadConfig(home).sync
            ? `The summary stays on this machine until the user approves it. They run \`${ownCommand("review")}\` in a terminal, or you run it, show them each record in full, and run the approve command it prints only after they say yes to that record.`
            : "",
        refresh: () => refreshFromTeam(ctx, store, LOOKUP_WAIT_MS),
      });
      return 0;
    }
    default:
      console.error(`Unknown command "${command}".\n\n${USAGE}`);
      return 1;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) process.exit(code);
    })
    .catch((error: unknown) => {
      console.error(`grapevine: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    });
}
