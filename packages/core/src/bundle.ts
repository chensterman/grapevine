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
/** Under 1 MiB, with room for the few fields a tool may add before it sends the manifest. */
const MAX_MANIFEST_BYTES = 1_000_000;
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

/** How many entries were left out of each list to keep the manifest small. `paths` are changed files. */
export type Omitted = Partial<Record<"paths" | "readPaths" | "files" | "pages" | "tools", number>>;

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
  /** Present only when something was left out. */
  omitted?: Omitted;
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

const formatManifest = (manifest: ShareManifest) => `${JSON.stringify(manifest, null, 2)}\n`;

/** Keeps at most `pathBytes` of changed files per repo and `otherBytes` of every other list, and counts the rest. */
function limitLists(manifest: ShareManifest, otherBytes: number, pathBytes: number): ShareManifest {
  const omitted: Omitted = {};
  const keep = <T>(name: keyof Omitted, entries: T[], bytes: number): T[] => {
    let room = bytes;
    const kept = entries.filter((entry) => {
      const size = Buffer.byteLength(JSON.stringify(entry));
      if (size > room) return false;
      room -= size;
      return true;
    });
    if (kept.length < entries.length) omitted[name] = (omitted[name] ?? 0) + entries.length - kept.length;
    return kept;
  };
  const { files, pages, tools } = manifest.inventory;
  return {
    ...manifest,
    repos: manifest.repos.map((repo) => ({
      ...repo,
      paths: keep("paths", repo.paths, pathBytes),
      readPaths: keep("readPaths", repo.readPaths, otherBytes),
    })),
    inventory: {
      files: keep("files", files, otherBytes),
      pages: keep("pages", pages, otherBytes),
      tools: keep("tools", tools, otherBytes),
    },
    omitted,
  };
}

/** Shortens the lists of a manifest that is too large. Changed files are cut only when nothing else is left to cut. */
function fitManifest(manifest: ShareManifest): ShareManifest {
  const fits = (candidate: ShareManifest) => Buffer.byteLength(formatManifest(candidate)) <= MAX_MANIFEST_BYTES;
  if (fits(manifest)) return manifest;
  const cuts = [
    (bytes: number) => limitLists(manifest, bytes, Number.POSITIVE_INFINITY),
    (bytes: number) => limitLists(manifest, 0, bytes),
  ];
  for (const cut of cuts) {
    if (!fits(cut(0))) continue;
    let low = 0;
    let high = MAX_MANIFEST_BYTES;
    while (high - low > 1000) {
      const middle = Math.floor((low + high) / 2);
      if (fits(cut(middle))) low = middle;
      else high = middle;
    }
    return cut(low);
  }
  throw new Error("This session touches too many repos to describe in one manifest.");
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

  const files = attributeFiles({ transcript: raw, cwd: options.cwd, existing: options.existing, git: options.git, detectPr: false, maxPaths: Number.POSITIVE_INFINITY });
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

  const manifest = fitManifest({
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
  });
  const manifestText = formatManifest(manifest);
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
