import { redact } from "./redact.ts";
import type { Transcript, TranscriptTurn } from "./transcript.ts";

export const CHAT_SCHEMA = "grapevine.chat/v1";

/** `prompt` is what the person typed, `reply` what the agent said back. */
export type ChatTurnKind = "prompt" | "reply" | "tool_call" | "tool_output";

export interface ChatTurn {
  kind: ChatTurnKind;
  text: string;
  /** The tool a `tool_call` or `tool_output` belongs to. */
  name?: string;
  at?: string;
}

/** A whole session with secrets and images removed, in one format whichever agent it came from. */
export interface Chat {
  schema: typeof CHAT_SCHEMA;
  agent: string;
  sessionId: string;
  /** `${agent}:${sessionId}`, the same key as the session's records. */
  sessionKey: string;
  startedAt?: string;
  endedAt?: string;
  counts: Record<ChatTurnKind, number>;
  /** How many secrets were replaced. */
  redactions: number;
  turns: ChatTurn[];
}

export interface ExportChatOptions {
  transcript: Transcript;
  agent: string;
  redactPatterns?: string[];
}

const DATA_URL = /data:[\w.+-]+\/[\w.+-]+;base64,[A-Za-z0-9+/=]+/g;
const IMAGE_REMOVED = "[image removed]";

/** Argument names whose value is a secret whatever it looks like. */
const SECRET_KEY = /(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)$/i;

/** Builds the full chat behind a session: every message, tool call, and tool output, untruncated and redacted. */
export function exportChat(options: ExportChatOptions): Chat {
  const { transcript, agent } = options;
  const patterns = options.redactPatterns ?? [];
  let redactions = 0;

  const clean = (text: string): string => {
    const result = redact(text.replace(DATA_URL, IMAGE_REMOVED), patterns);
    redactions += result.count;
    return result.text;
  };

  // Arguments are redacted value by value, before they become JSON: escaping a file's line breaks and
  // quotes would hide the secrets in it from patterns that expect plain text.
  const cleanInput = (value: unknown): unknown => {
    if (typeof value === "string") return clean(value);
    if (Array.isArray(value)) return value.map(cleanInput);
    if (value === null || typeof value !== "object") return value;
    if ("type" in value && value.type === "base64" && "data" in value) return IMAGE_REMOVED;
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => {
        if (typeof inner !== "string" || !inner || !SECRET_KEY.test(key)) return [clean(key), cleanInput(inner)];
        redactions += 1;
        return [key, "[REDACTED:argument]"];
      }),
    );
  };

  const turnOf = (turn: TranscriptTurn): ChatTurn => {
    const { at, tool } = turn;
    const name = tool?.name && clean(tool.name);
    if (tool?.kind === "call") {
      const input = cleanInput(tool.input);
      return { kind: "tool_call", name, text: typeof input === "string" ? input : JSON.stringify(input ?? {}, null, 2), at };
    }
    if (tool?.kind === "output") return { kind: "tool_output", name, text: clean(tool.output), at };
    const kind = turn.role === "user" ? "prompt" : turn.role === "assistant" ? "reply" : "tool_output";
    return { kind, text: clean(turn.text), at };
  };

  const turns = transcript.turns.filter((turn) => turn.text.trim()).map(turnOf);
  const counts: Chat["counts"] = { prompt: 0, reply: 0, tool_call: 0, tool_output: 0 };
  for (const turn of turns) counts[turn.kind] += 1;
  return {
    schema: CHAT_SCHEMA,
    agent,
    sessionId: transcript.sessionId,
    sessionKey: `${agent}:${transcript.sessionId}`,
    startedAt: transcript.startedAt,
    endedAt: transcript.endedAt,
    counts,
    redactions,
    turns,
  };
}

/** JSON Lines: everything about the chat on the first line, then one turn per line. */
export function formatChat(chat: Chat): string {
  const { turns, ...header } = chat;
  return `${[header, ...turns].map((line) => JSON.stringify(line)).join("\n")}\n`;
}
