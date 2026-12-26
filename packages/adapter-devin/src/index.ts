import { Database } from "bun:sqlite";
import {
  type ShareRequest,
  shareRequestFromToolCall,
  type Transcript,
  type TranscriptTurn,
  truncate,
} from "@chensterman/grapevine-core";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const AGENT = "devin";

/** Devin tools whose arguments name the file being changed. */
const EDIT_TOOLS: Record<string, string> = { write: "file_path", edit: "file_path", notebook_edit: "notebook_path" };

/** Devin tools whose arguments name a file being read. */
const READ_TOOLS: Record<string, string> = { read: "file_path", notebook_read: "notebook_path" };

const SHELL_TOOLS = new Set(["exec"]);

/** File headers in an `apply_patch` call. The patch may arrive as raw text or inside a JSON string. */
const PATCH_FILE = /\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)(?=\\n|\n|["'`]|$)/g;

/** The columns of Devin's `sessions` table that a transcript needs. Times are unix seconds. */
export interface DevinSession {
  id: string;
  working_directory?: string | null;
  /** `node_id` of the newest message in the conversation the person sees. */
  main_chain_id?: number | null;
  created_at?: number | null;
  last_activity_at?: number | null;
}

/** One row of Devin's `message_nodes` table: a message and the message it follows. */
export interface DevinNode {
  node_id: number;
  parent_node_id: number | null;
  /** JSON: `{ role, content, tool_calls, metadata }`. */
  chat_message: string;
  created_at: number;
  /** JSON: `{ is_system_prefix }`. */
  metadata?: string | null;
}

interface ToolCall {
  id?: string;
  name?: string;
  /** An object, a JSON string, or raw text for freeform tools such as `apply_patch`. */
  arguments?: unknown;
}

interface ChatMessage {
  message_id?: string;
  role?: string;
  content?: string | { text?: string }[] | null;
  tool_calls?: ToolCall[] | null;
  tool_call_id?: string;
  metadata?: { is_user_input?: boolean } | null;
}

function parseJson<T>(text: string | null | undefined): T | undefined {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

function textOf(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => block?.text ?? "").join("\n");
}

function argumentsOf(value: unknown): { input: Record<string, unknown>; text: string } {
  const parsed = typeof value === "string" ? parseJson<unknown>(value) : value;
  const input = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  return { input, text: typeof value === "string" ? value : JSON.stringify(value ?? {}) };
}

const isoTime = (seconds: number | null | undefined) =>
  typeof seconds === "number" ? new Date(seconds * 1000).toISOString() : undefined;

/**
 * Builds a transcript from one Devin session's rows.
 *
 * A session's messages form a forest: each message points at the one before it, a rewind starts a
 * new branch, and each subagent has its own tree. The turns come from the main conversation only,
 * read backwards from `main_chain_id`. Changed files and share calls come from every message, so
 * they survive a rewind or a compaction that starts the conversation over from a summary.
 */
export function parseDevinSession(session: DevinSession, nodes: DevinNode[]): Transcript {
  const cwd = session.working_directory || undefined;
  const ordered = [...nodes].sort((a, b) => a.node_id - b.node_id);
  const messages = new Map<number, ChatMessage>();
  for (const node of ordered) {
    const message = parseJson<ChatMessage>(node.chat_message);
    if (message && !parseJson<{ is_system_prefix?: boolean }>(node.metadata)?.is_system_prefix) messages.set(node.node_id, message);
  }

  const touched = new Set<string>();
  const read = new Set<string>();
  let shareRequest: ShareRequest | undefined;
  let ranCommands = false;
  const inSession = (path: string) => (isAbsolute(path) || !cwd ? path : join(cwd, path));
  for (const message of messages.values()) {
    for (const call of message.tool_calls ?? []) {
      if (!call.name) continue;
      const { input, text } = argumentsOf(call.arguments);
      const editKey = EDIT_TOOLS[call.name];
      const edited = editKey ? input[editKey] : undefined;
      if (typeof edited === "string") touched.add(inSession(edited));
      const readKey = READ_TOOLS[call.name];
      const opened = readKey ? input[readKey] : undefined;
      if (typeof opened === "string") read.add(inSession(opened));
      if (call.name === "apply_patch") for (const match of text.matchAll(PATCH_FILE)) touched.add(inSession(match[1]!.trim()));
      if (SHELL_TOOLS.has(call.name)) ranCommands = true;
      shareRequest = shareRequestFromToolCall(call.name, input) ?? shareRequest;
    }
  }

  const byId = new Map(ordered.map((node) => [node.node_id, node]));
  const chain: DevinNode[] = [];
  const walked = new Set<number>();
  let next = byId.get(session.main_chain_id ?? ordered.at(-1)?.node_id ?? -1);
  while (next && !walked.has(next.node_id)) {
    walked.add(next.node_id);
    chain.push(next);
    next = next.parent_node_id === null ? undefined : byId.get(next.parent_node_id);
  }
  chain.reverse();

  // Devin marks what the person typed; other user messages are context the harness added.
  const marksInput = chain.some((node) => messages.get(node.node_id)?.metadata?.is_user_input);
  const turns: TranscriptTurn[] = [];
  const seen = new Set<string>();
  const toolNames = new Map<string, string>();
  for (const node of chain) {
    const message = messages.get(node.node_id);
    if (!message) continue;
    if (message.message_id) {
      if (seen.has(message.message_id)) continue;
      seen.add(message.message_id);
    }
    const text = textOf(message.content);
    const at = isoTime(node.created_at);
    if (message.role === "user") {
      if (text.trim() && (!marksInput || message.metadata?.is_user_input)) turns.push({ role: "user", text, at });
    } else if (message.role === "assistant") {
      if (text.trim()) turns.push({ role: "assistant", text, at });
      for (const call of message.tool_calls ?? []) {
        if (!call.name) continue;
        const { input, text: shown } = argumentsOf(call.arguments);
        if (call.id) toolNames.set(call.id, call.name);
        const detail = { kind: "call" as const, name: call.name, input: Object.keys(input).length ? input : shown };
        turns.push({ role: "tool", text: `${call.name}(${truncate(shown, 200)})`, at, tool: detail });
      }
    } else if (message.role === "tool") {
      const name = toolNames.get(message.tool_call_id ?? "");
      if (text.trim()) turns.push({ role: "tool", text: `result: ${text}`, at, tool: { kind: "output", name, output: text } });
    }
  }

  return {
    sessionId: session.id,
    cwd,
    startedAt: isoTime(session.created_at ?? chain[0]?.created_at),
    endedAt: isoTime(chain.at(-1)?.created_at ?? session.last_activity_at),
    turns,
    touchedPaths: [...touched],
    readPaths: [...read].filter((path) => !touched.has(path)),
    ranCommands,
    shareRequest,
  };
}

/** Where Devin CLI and Desktop keep every local session. */
export function sessionsDbPath(env: Record<string, string | undefined> = process.env): string {
  return join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "devin", "cli", "sessions.db");
}

/** Reads one session from Devin's session database, which is opened read-only. */
export function loadDevinTranscript(dbPath: string, sessionId: string): Transcript {
  const db = new Database(dbPath, { readonly: true });
  try {
    // Devin may be writing the turn that just ended.
    db.run("PRAGMA busy_timeout = 2000");
    const session = db
      .query("SELECT id, working_directory, main_chain_id, created_at, last_activity_at FROM sessions WHERE id = ?")
      .get(sessionId) as DevinSession | null;
    if (!session) throw new Error(`No Devin session "${sessionId}" in ${dbPath}`);
    const nodes = db
      .query("SELECT node_id, parent_node_id, chat_message, created_at, metadata FROM message_nodes WHERE session_id = ? ORDER BY node_id")
      .all(sessionId) as DevinNode[];
    return parseDevinSession(session, nodes);
  } finally {
    db.close();
  }
}

export interface DevinHookInput {
  session_id: string;
  /** The session database. Devin keeps no transcript file per session. */
  transcript_path: string;
  cwd?: string;
  hook_event_name?: string;
}

/** Devin names the session but not where it is stored, and gives the project root in `DEVIN_PROJECT_DIR`. */
export function parseHookInput(raw: string, env: Record<string, string | undefined> = process.env): DevinHookInput | null {
  try {
    const input = JSON.parse(raw) as { session_id?: unknown; cwd?: unknown; hook_event_name?: unknown };
    if (typeof input.session_id !== "string") return null;
    return {
      session_id: input.session_id,
      transcript_path: sessionsDbPath(env),
      cwd: (typeof input.cwd === "string" && input.cwd) || env.DEVIN_PROJECT_DIR || undefined,
      hook_event_name: typeof input.hook_event_name === "string" ? input.hook_event_name : undefined,
    };
  } catch {
    return null;
  }
}

/** Stop fires after every agent turn (throttled by the CLI); SessionEnd fires once when the session closes. */
export const HOOK_EVENTS = ["Stop", "SessionEnd"] as const;

interface HookCommand {
  type: string;
  command?: string;
  timeout?: number;
}

interface HookGroup {
  matcher?: string;
  hooks?: HookCommand[];
}

/** Devin's user config (`~/.config/devin/config.json`), which holds hooks under `hooks`. */
export type DevinConfig = Record<string, unknown> & { hooks?: Record<string, HookGroup[]> };

export function isGrapevineHook(command: string | undefined): boolean {
  return Boolean(command?.includes("grapevine") && command.includes("hook devin"));
}

/** Adds grapevine's hooks to a Devin config object. Idempotent; leaves other hooks and settings alone. */
export function installHooks(file: DevinConfig, command: string): { file: DevinConfig; changed: boolean } {
  const next = structuredClone(file);
  next.hooks ??= {};
  let changed = false;
  for (const event of HOOK_EVENTS) {
    const groups = next.hooks[event] ?? [];
    const existing = groups.flatMap((group) => group.hooks ?? []).find((hook) => isGrapevineHook(hook.command));
    if (existing?.command === command) continue;
    if (existing) existing.command = command;
    else groups.push({ hooks: [{ type: "command", command, timeout: 10 }] });
    next.hooks[event] = groups;
    changed = true;
  }
  return { file: next, changed };
}

export function uninstallHooks(file: DevinConfig): { file: DevinConfig; changed: boolean } {
  const next = structuredClone(file);
  let changed = false;
  for (const [event, groups] of Object.entries(next.hooks ?? {})) {
    const kept = groups
      .map((group) => {
        const hooks = (group.hooks ?? []).filter((hook) => !isGrapevineHook(hook.command));
        if (hooks.length !== (group.hooks ?? []).length) changed = true;
        return { ...group, hooks };
      })
      .filter((group) => group.hooks.length > 0);
    if (kept.length) next.hooks![event] = kept;
    else delete next.hooks![event];
  }
  if (next.hooks && Object.keys(next.hooks).length === 0) delete next.hooks;
  return { file: next, changed };
}
