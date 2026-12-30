import { attributeFiles, type RepoGroup, sessionStart } from "./attribute.ts";
import { verifySummary } from "./evidence.ts";
import { type GitInfo, issueFromBranch } from "./git.ts";
import { redact, redactTranscript } from "./redact.ts";
import type { Store } from "./store.ts";
import { HEURISTIC, heuristicSummarizer, type Summarizer, type Summary } from "./summarize.ts";
import { renderTranscript, type Transcript } from "./transcript.ts";
import type { ContextRecord, RecordItem } from "./types.ts";

export interface CaptureOptions {
  transcript: Transcript;
  agent: string;
  store: Store;
  summarizer: Summarizer;
  cwd?: string;
  redactPatterns?: string[];
  transcriptRef?: string;
  detectPr?: boolean;
  issuePattern?: string;
  /** Overrides git inspection and treats every file as part of this one repo, mainly for tests. */
  git?: GitInfo;
  now?: Date;
  onWarning?: (message: string) => void;
}

/**
 * Redacts, summarizes, and stores one session: one record for each repo it changed files in, since
 * one workspace can hold several clones and worktrees. The record for the repo with the most changed
 * files comes first. Returns no records when the session has no user input.
 */
export async function capture(options: CaptureOptions): Promise<ContextRecord[]> {
  const { transcript: raw, store, agent } = options;
  if (!raw.turns.some((turn) => turn.role === "user" && turn.text.trim())) return [];

  const patterns = options.redactPatterns ?? [];
  const clean = (text: string) => redact(text, patterns).text;

  const transcript = redactTranscript(raw, patterns);
  const sessionKey = `${agent}:${raw.sessionId}`;
  const existing = await store.listBySession(sessionKey);
  const startedAt = sessionStart(raw, existing);
  const { groups, gitOf, base, owners } = attributeFiles({ ...options, existing });
  const primary = groups[0]!;
  const priorOf = (group: RepoGroup) => existing.find((record) => record.repo === group.repo);
  const shownPaths = [...owners.keys()];
  const input = { transcript, rendered: renderTranscript(transcript), paths: shownPaths, branch: gitOf(primary).branch };

  let summary: Summary;
  let failed = false;
  try {
    summary = await options.summarizer.summarize(input);
  } catch (error) {
    options.onWarning?.(`${options.summarizer.name} failed, using heuristic summary: ${String(error)}`);
    summary = await heuristicSummarizer().summarize(input);
    failed = true;
  }

  const verified = verifySummary(summary, transcript, base, shownPaths);
  if (verified.dropped > 0) {
    options.onWarning?.(`Dropped ${verified.dropped} summary item(s) that no transcript turn supports`);
  }
  /** An item goes to each repo whose files it cites. Items that cite no file go to the first record. */
  const itemsFor = (items: RecordItem[], repo: string): RecordItem[] =>
    items.flatMap((item) => {
      const paths = item.paths.flatMap((path) => {
        const owner = owners.get(path);
        return owner?.repo === repo ? [owner.path] : [];
      });
      if (paths.length === 0 && (item.paths.length > 0 || repo !== primary.repo)) return [];
      return [{ text: clean(item.text), paths: [...new Set(paths)] }];
    });

  // A capture that had no model to ask must not replace what a model wrote earlier: neither a failed call
  // nor the heuristic (which runs when the key is missing) knows more than the task and the files.
  const noModel = failed || options.summarizer.name === HEURISTIC;
  const keeps = (prior: ContextRecord): boolean =>
    failed ||
    (noModel && prior.decisions.length + prior.deadEnds.length + prior.openQuestions.length + prior.pending.length > 0);

  const now = (options.now ?? new Date()).toISOString();
  const records = groups.map((group): ContextRecord => {
    const prior = priorOf(group);
    const kept = prior && keeps(prior) ? prior : undefined;
    const info = gitOf(group);
    const { branch } = info;
    const readPaths = [...group.read.keys()];
    return {
      id: prior?.id ?? crypto.randomUUID(),
      sessionKey,
      repo: group.repo,
      branch,
      pr: info.pr ?? prior?.pr,
      issue: issueFromBranch(branch, options.issuePattern) ?? prior?.issue,
      author: info.author,
      agent,
      startedAt: startedAt ?? now,
      updatedAt: now,
      task: kept?.task ?? (clean(summary.task) || prior?.task || "Untitled session"),
      paths: [...group.paths.keys()],
      readPaths: readPaths.length ? readPaths : undefined,
      decisions: kept?.decisions ?? itemsFor(verified.decisions, group.repo),
      deadEnds: kept?.deadEnds ?? itemsFor(verified.deadEnds, group.repo),
      openQuestions: kept?.openQuestions ?? itemsFor(verified.openQuestions, group.repo),
      pending: kept?.pending ?? itemsFor(verified.pending, group.repo),
      status: kept?.status ?? summary.status,
      commit: info.head ?? prior?.commit,
      transcriptRef: options.transcriptRef,
    };
  });
  for (const record of records) await store.upsert(record);
  // A record for a repo the session no longer has files in is left over from before its files were
  // known, or from before the repo's identity changed. One a model wrote stays until a model replaces it.
  const repos = new Set(groups.map((group) => group.repo));
  for (const prior of existing) if (!repos.has(prior.repo) && !keeps(prior)) await store.delete(prior.id);
  return records;
}
