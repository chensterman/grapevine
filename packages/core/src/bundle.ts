import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { attributeFiles, type SessionFiles } from "./attribute.ts";
import { verifySummary } from "./evidence.ts";
import { type Chat, exportChat, formatChat } from "./export.ts";
import { writePrivateFile } from "./files.ts";
import type { GitInfo } from "./git.ts";
import { redact, redactTranscript } from "./redact.ts";
import { agentSummarizer, heuristicSummarizer, type Summary } from "./summarize.ts";
import { mcpTarget, renderTranscript, type Transcript, truncate } from "./transcript.ts";
import type { ContextRecord, RecordItem, RecordStatus } from "./types.ts";

export const SHARE_SCHEMA = "grapevine.share/v1";

const FIRST_PROMPT_CHARS = 300;
const CHAT_FILE = "chat.jsonl";
const MANIFEST_FILE = "manifest.json";

export interface SharedRepo {
  repo: string;
  branch?: string;
  commit?: string;
  /** Repo-relative files the session changed. */
  paths: string[];
  /** Repo-relative files the session read without changing. */
  readPaths: string[];
}

export interface SharedSummary {
  task: string;
  /** Item paths are repo-relative. */
  decisions: RecordItem[];
  deadEnds: RecordItem[];
  openQuestions: RecordItem[];
  pending: RecordItem[];
  status: RecordStatus;
}

/** What the session's tool calls brought into the chat, so a person can see it without reading every turn. */
export interface Inventory {
  /**
   * Files opened with a reading tool: repo-relative in the first repo, `<repo>/<path>` in another, and
   * otherwise absolute with the home folder as `~`.
   */
  files: string[];
  /** URLs the tools were given. */
  pages: string[];
  tools: { name: string; calls: number }[];
}

/** Describes `chat.jsonl` in the same folder. Everything in it is redacted. */
export interface ShareManifest extends Omit<Chat, "schema" | "turns"> {
  schema: typeof SHARE_SCHEMA;
  repos: SharedRepo[];
  summary: SharedSummary | null;
  /** Shortened, so a person can tell it is the right chat. */
  firstPrompt: string;
  inventory: Inventory;
  /** SHA-256 of the bytes of `chat.jsonl`. */
  chatSha256: string;
}

export interface ShareBundle {
  /** The text of `chat.jsonl`. */
  chat: string;
  manifest: ShareManifest;
  /** The text of `manifest.json`. */
  manifestText: string;
  /** SHA-256 of both files' bytes, the chat first. A yes to this value covers exactly these files. */
  approval: string;
}

export interface ShareBundleOptions {
  transcript: Transcript;
  agent: string;
  cwd?: string;
  /** Written by the person's own coding agent. Without it the summary has only the task. */
  summary?: Summary;
  /** Earlier records of the session, which know the repo of a checkout that has since been deleted. */
  existing?: ContextRecord[];
  redactPatterns?: string[];
  git?: GitInfo;
  onWarning?: (message: string) => void;
}

const sha256 = (...parts: string[]) => parts.reduce((hash, part) => hash.update(part), createHash("sha256")).digest("hex");

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

const URL_PATTERN = /https?:\/\/[^\s"'`<>|;)\\]+/g;

/** URLs a tool was pointed at: an argument that is a URL, or one inside a shell command. */
function pagesIn(value: unknown, key = ""): string[] {
  if (typeof value === "string") {
    if (/^(?:command|cmd)$/.test(key)) return (value.match(URL_PATTERN) ?? []).map((url) => url.replace(/[.,]+$/, ""));
    return /^https?:\/\/\S+$/.test(value.trim()) ? [value.trim()] : [];
  }
  if (Array.isArray(value)) return value.flatMap((inner) => pagesIn(inner, key));
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([name, inner]) => pagesIn(inner, name));
}

function takeInventory(transcript: Transcript, files: SessionFiles, clean: (text: string) => string): Inventory {
  const first = files.groups[0]!.repo;
  const home = homedir();
  const label = (path: string): string => {
    const located = files.locate(path);
    if (located) return located.repo === first ? located.path : `${located.repo}/${located.path}`;
    return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
  };
  const pages: string[] = [];
  const calls = new Map<string, number>();
  for (const { tool } of transcript.turns) {
    if (tool?.kind !== "call") continue;
    const input = tool.input && typeof tool.input === "object" ? (tool.input as Record<string, unknown>) : {};
    const target = mcpTarget(input);
    const name = clean(target ? `${target.server}/${target.tool}` : tool.name);
    calls.set(name, (calls.get(name) ?? 0) + 1);
    pages.push(...pagesIn(input));
  }
  return {
    files: sorted((transcript.readPaths ?? []).map((path) => clean(label(path)))),
    pages: sorted(pages.map(clean)),
    tools: [...calls]
      .map(([name, count]) => ({ name, calls: count }))
      .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)),
  };
}

/**
 * Builds what a person would share of one session: the full redacted chat and a manifest that describes
 * it. The result depends only on the session, its files, and the summary, so the same input gives the
 * same `approval`.
 */
export async function buildShareBundle(options: ShareBundleOptions): Promise<ShareBundle> {
  const { transcript: raw, agent, redactPatterns = [] } = options;
  const clean = (text: string) => redact(text, redactPatterns).text;
  const exported = exportChat({ transcript: raw, agent, redactPatterns });
  const { turns, ...header } = exported;
  const chat = formatChat(exported);

  const files = attributeFiles({ transcript: raw, cwd: options.cwd, existing: options.existing, git: options.git, detectPr: false });
  const shownPaths = [...files.owners.keys()];
  const transcript = redactTranscript(raw, redactPatterns);
  const summarizer = options.summary ? agentSummarizer(options.summary) : heuristicSummarizer();
  const summary = await summarizer.summarize({ transcript, rendered: renderTranscript(transcript), paths: shownPaths });
  const verified = verifySummary(summary, transcript, files.base, shownPaths);
  if (verified.dropped > 0) {
    options.onWarning?.(`Dropped ${verified.dropped} summary item(s) that no transcript turn supports`);
  }
  const itemsOf = (items: RecordItem[]): RecordItem[] =>
    items.map((item) => ({
      text: clean(item.text),
      paths: sorted(item.paths.flatMap((path) => files.owners.get(path)?.path ?? []).map(clean)),
    }));

  const manifest: ShareManifest = {
    ...header,
    schema: SHARE_SCHEMA,
    repos: files.groups.map((group) => {
      const { branch, head } = files.gitOf(group);
      return {
        repo: clean(group.repo),
        branch: branch && clean(branch),
        commit: head,
        paths: sorted([...group.paths.keys()].map(clean)),
        readPaths: sorted([...group.read.keys()].map(clean)),
      };
    }),
    summary: {
      task: clean(summary.task),
      decisions: itemsOf(verified.decisions),
      deadEnds: itemsOf(verified.deadEnds),
      openQuestions: itemsOf(verified.openQuestions),
      pending: itemsOf(verified.pending),
      status: summary.status,
    },
    firstPrompt: truncate((turns.find((turn) => turn.kind === "prompt")?.text ?? "").replace(/\s+/g, " ").trim(), FIRST_PROMPT_CHARS),
    inventory: takeInventory(raw, files, clean),
    chatSha256: sha256(chat),
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  return { chat, manifest, manifestText, approval: sha256(chat, manifestText) };
}

/** Writes the bundle to a folder only its owner can open, replacing an earlier one. */
export function writeShareBundle(dir: string, bundle: ShareBundle): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The folder's permissions are about to change, so it must be a bundle's own and not, say, a project.
  const other = readdirSync(dir).find((name) => !name.startsWith(CHAT_FILE) && !name.startsWith(MANIFEST_FILE));
  if (other) throw new Error(`${dir} already holds other files, such as ${other}. Pass --out a new or empty folder.`);
  chmodSync(dir, 0o700);
  writePrivateFile(join(dir, CHAT_FILE), bundle.chat);
  writePrivateFile(join(dir, MANIFEST_FILE), bundle.manifestText);
}
