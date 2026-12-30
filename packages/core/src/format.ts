import type { Omitted, ShareManifest } from "./bundle.ts";
import type { ScoredRecord } from "./store.ts";
import type { SharedRecord } from "./sync.ts";
import type { ContextRecord, RecordItem } from "./types.ts";

const MAX_LISTED_PATHS = 8;

export function relativeTime(iso: string, now = new Date()): string {
  const ms = now.getTime() - Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export interface FormatOptions {
  now?: Date;
  /** Which of a record's paths changed after it was captured. */
  changedSince?: (record: ContextRecord) => string[];
}

function section(title: string, items: RecordItem[], changed: Set<string>): string[] {
  const line = (item: RecordItem) => {
    const stale = item.paths.filter((path) => changed.has(path));
    return stale.length ? `- ${item.text} (changed since: ${stale.join(", ")})` : `- ${item.text}`;
  };
  return items.length ? [`${title}:`, ...items.map(line)] : [];
}

/** Pending items describe a moment, like a review being awaited, so they are hidden once the record is older than this. */
export const PENDING_MAX_AGE_DAYS = 7;

function pendingIsFresh(record: ContextRecord, now: Date): boolean {
  const ageMs = now.getTime() - Date.parse(record.updatedAt);
  return !Number.isNaN(ageMs) && ageMs <= PENDING_MAX_AGE_DAYS * 86_400_000;
}

export function formatRecord(record: ContextRecord, options: FormatOptions = {}): string {
  const now = options.now ?? new Date();
  const changedPaths = options.changedSince?.(record) ?? [];
  const changed = new Set(changedPaths);
  const links = [
    record.branch && `branch ${record.branch}`,
    record.pr && `PR ${record.pr}`,
    record.issue && `issue ${record.issue}`,
  ].filter(Boolean);
  const listed = (paths: string[]) =>
    paths.slice(0, MAX_LISTED_PATHS).join(", ") +
    (paths.length > MAX_LISTED_PATHS ? ` (+${paths.length - MAX_LISTED_PATHS} more)` : "");
  const readPaths = record.readPaths ?? [];
  return [
    `### ${record.task}`,
    `${record.status} · ${record.author} via ${record.agent} · ${relativeTime(record.updatedAt, now)} · ${record.repo}`,
    ...(links.length ? [links.join(" · ")] : []),
    ...(record.paths.length ? [`Paths: ${listed(record.paths)}`] : []),
    ...(readPaths.length ? [`Read without changing: ${listed(readPaths)}`] : []),
    ...(changedPaths.length
      ? [`Changed since this session: ${changedPaths.join(", ")}. Check the current code before relying on notes about them.`]
      : []),
    ...section("Decisions", record.decisions, changed),
    ...section("Dead ends", record.deadEnds, changed),
    ...section("Open questions", record.openQuestions, changed),
    ...(pendingIsFresh(record, now) ? section("Pending when last captured", record.pending, changed) : []),
    `id: ${record.id}`,
  ].join("\n");
}

export function formatResults(results: ScoredRecord[], options: FormatOptions = {}): string {
  return results.map((result) => formatRecord(result.record, options)).join("\n\n");
}

const MAX_PREVIEW_LINES = 40;

/** Text from a chat can hold terminal escape codes, which could hide or rewrite part of what a person approves. */
const printable = (text: string) => text.replace(/[\p{Cc}\p{Bidi_Control}]+/gu, " ");

function list(title: string, lines: string[], seeRest?: string): string[] {
  if (lines.length === 0) return [];
  const shown = seeRest ? lines.slice(0, MAX_PREVIEW_LINES) : lines;
  const rest = lines.length - shown.length;
  return [`${title} (${lines.length}):`, ...shown.map((line) => `  ${printable(line)}`), ...(rest ? [`  and ${rest} more in ${seeRest}`] : [])];
}

function summaryLines(summary: Pick<SharedRecord, "decisions" | "deadEnds" | "openQuestions" | "pending">): string[] {
  const line = ({ text, paths }: RecordItem) => (paths.length ? `- ${text} (${paths.join(", ")})` : `- ${text}`);
  return [
    ...list("Decisions", summary.decisions.map(line)),
    ...list("Dead ends", summary.deadEnds.map(line)),
    ...list("Open questions", summary.openQuestions.map(line)),
    ...list("Pending", summary.pending.map(line)),
  ];
}

const OMITTED_NAMES: Record<keyof Omitted, string> = {
  paths: "changed files",
  readPaths: "files read in the repos",
  files: "files the agent opened",
  pages: "pages the agent opened",
  tools: "tools it used",
};

function omittedLines(omitted: Omitted = {}): string[] {
  const names = (Object.keys(OMITTED_NAMES) as (keyof Omitted)[]).filter((name) => omitted[name]);
  if (names.length === 0) return [];
  return [
    `Too long to list in full. Left out below and in the manifest: ${names.map((name) => `${omitted[name]} ${OMITTED_NAMES[name]}`).join(", ")}. The chat may still mention them.`,
    ...(omitted.paths ? ["This chat can't be found by the changed files that were left out."] : []),
  ];
}

/** What a person reads before they agree to share the bundle in `dir`. */
export function formatSharePreview(manifest: ShareManifest, options: { dir: string; approval: string; ranCommands?: boolean }): string {
  const { counts, inventory, summary } = manifest;
  const manifestPath = `${options.dir}/manifest.json`;
  return [
    `First prompt: ${printable(manifest.firstPrompt)}`,
    `Session: ${printable(manifest.sessionKey)}${manifest.startedAt ? `, started ${manifest.startedAt}` : ""}`,
    `Chat: ${counts.prompt} prompt(s), ${counts.reply} repl${counts.reply === 1 ? "y" : "ies"}, ${counts.tool_call} tool call(s), ${counts.tool_output} tool output(s)`,
    `Secrets redacted: ${manifest.redactions}. Redaction catches known secret formats, not everything private.`,
    ...omittedLines(manifest.omitted),
    "",
    ...manifest.repos.flatMap((repo) => [
      `Repo: ${printable(repo.repo)}${repo.branch ? `, branch ${printable(repo.branch)}` : ""}`,
      ...(repo.paths.length ? list("Changed files", repo.paths, manifestPath) : ["No changed files."]),
    ]),
    "",
    "What the agent opened, which the chat may quote in full:",
    ...list("Files the agent opened", inventory.files, manifestPath),
    ...list("Pages the agent opened", inventory.pages, manifestPath),
    ...list("Tools it used", inventory.tools.map(({ name, calls }) => `${name}: ${calls}`), manifestPath),
    ...(options.ranCommands ? ["The agent also ran shell commands. Files and pages they printed are in the chat but may not be listed here."] : []),
    "",
    ...(summary ? [`Summary: ${printable(summary.task)} (${summary.status})`, ...summaryLines(summary)] : ["No summary."]),
    "",
    `Bundle: ${options.dir}`,
    `Full chat: ${options.dir}/chat.jsonl`,
    `Approval: ${options.approval}`,
    "Nothing was sent.",
  ].join("\n");
}

/** Everything in a record that would leave the machine, for the person to approve. */
export function formatSharedRecord(record: SharedRecord): string {
  const field = (name: string, value: string | undefined) => (value ? [`${name}: ${printable(value)}`] : []);
  return [
    ...field("Task", `${record.task} (${record.status})`),
    ...field("Repo", record.repo),
    ...field("Branch", record.branch),
    ...field("Commit", record.commit),
    ...field("PR", record.pr),
    ...field("Issue", record.issue),
    ...field("Author", record.author),
    ...field("Session", record.sessionKey),
    ...field("Started", record.startedAt),
    ...field("Updated", record.updatedAt),
    ...list("Changed files", record.paths),
    ...list("Read files", record.readPaths ?? []),
    ...summaryLines(record),
  ].join("\n");
}
