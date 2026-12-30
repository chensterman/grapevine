import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { createPathLocator, type GitInfo, type LocatedPath, readGitInfo, realPath, toRepoRelative } from "./git.ts";
import { normalizePath } from "./rank.ts";
import type { Transcript } from "./transcript.ts";
import type { ContextRecord } from "./types.ts";

const MAX_PATHS = 200;

export interface AttributeOptions {
  transcript: Transcript;
  cwd?: string;
  /** What earlier captures recorded for the session. */
  existing?: ContextRecord[];
  detectPr?: boolean;
  /** How many changed files, and how many read ones, to keep per repo. The rest are dropped. */
  maxPaths?: number;
  /** Overrides git inspection and treats every file as part of this one repo, mainly for tests. */
  git?: GitInfo;
}

/** The files a session changed in one repo. Worktrees of the same repo share a group. */
export interface RepoGroup {
  repo: string;
  /** Repo-relative path to the checkout the file was changed in. */
  paths: Map<string, string>;
  /** The same for files the session read without changing. */
  read: Map<string, string>;
}

/** Which files a session changed and read, told apart by repo. */
export interface SessionFiles {
  /** At least one. The repo with the most changed files comes first. */
  groups: RepoGroup[];
  /** Branch, author, and commit come from the group's main checkout, or from its last record when that is deleted. */
  gitOf(group: RepoGroup): Pick<GitInfo, "branch" | "author" | "pr" | "head">;
  /** Finds the repo a path belongs to. */
  locate(path: string): LocatedPath | null;
  /** The folder the keys of `owners` are relative to. */
  base: string;
  /**
   * The changed files as one list. With one checkout the keys are repo-relative; with several they are
   * relative to the folder the checkouts share, so the same path in two checkouts stays distinct.
   */
  owners: Map<string, { repo: string; path: string }>;
}

/** The checkout holding most of the group's files, which supplies its branch and commit. */
function mainRoot(group: RepoGroup): string | undefined {
  const counts = new Map<string, number>();
  const roots = group.paths.size ? group.paths.values() : group.read.values();
  for (const root of roots) counts.set(root, (counts.get(root) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

function commonDir(dirs: string[]): string {
  const [first = [], ...rest] = dirs.map((dir) => dir.split(sep));
  let shared = first.length;
  for (const parts of rest) {
    let index = 0;
    while (index < shared && parts[index] === first[index]) index += 1;
    shared = index;
  }
  return first.slice(0, shared).join(sep) || sep;
}

/**
 * Git-changed files modified since the session started, for sessions that ran shell commands. The
 * working tree also holds other sessions' and earlier uncommitted work, which this can't fully exclude.
 */
function changedDuringSession(root: string, paths: string[], startedAt: string | undefined): string[] {
  const since = startedAt ? Date.parse(startedAt) : Number.NaN;
  if (Number.isNaN(since)) return [];
  return paths.filter((path) => {
    try {
      return statSync(join(root, path)).mtimeMs >= since;
    } catch {
      return false;
    }
  });
}

/** When the session started, from its first capture when there was one. */
export function sessionStart(transcript: Transcript, existing: ContextRecord[]): string | undefined {
  return existing.find((record) => record.startedAt)?.startedAt ?? transcript.startedAt;
}

/** Works out which files a session changed and read, and which repo each belongs to, from its tool calls and git. */
export function attributeFiles(options: AttributeOptions): SessionFiles {
  const { transcript: raw, existing = [], maxPaths = MAX_PATHS } = options;
  const cwd = options.cwd ?? raw.cwd ?? process.cwd();
  const gitOptions = { detectPr: options.detectPr ?? true };
  const home = options.git ?? readGitInfo(cwd, gitOptions);
  const infoByRoot = new Map([[home.root, home]]);
  const infoFor = (root: string): GitInfo => {
    const info = infoByRoot.get(root) ?? readGitInfo(root, gitOptions);
    infoByRoot.set(root, info);
    return info;
  };
  const startedAt = sessionStart(raw, existing);

  // A checkout deleted since an earlier capture, like a worktree removed once its branch merged, can no
  // longer say which repo it is. A file is known to be from one when it ends with a path that capture
  // recorded and the folder above that path is gone. Longer recorded paths are tried first.
  const recorded = existing
    .flatMap((record) => record.paths.map((path) => ({ repo: record.repo, path })))
    .sort((a, b) => b.path.length - a.path.length);
  const deleted = new Map<string, string>();
  for (const path of raw.touchedPaths) {
    const match = isAbsolute(path) && recorded.find((entry) => normalizePath(path).endsWith(`/${entry.path}`));
    if (!match) continue;
    const root = path.slice(0, -(match.path.length + 1));
    // Symlinks are resolved so the root lines up with the roots git reports for other checkouts.
    if (!existsSync(root)) deleted.set(realPath(root), match.repo);
  }
  const locateOnDisk = createPathLocator(home, options.git ? () => null : undefined);
  const locate = (path: string): LocatedPath | null => {
    for (const [root, repo] of isAbsolute(path) ? deleted : []) {
      const inRoot = toRepoRelative(root, path);
      if (inRoot !== null) return { root, repo, path: inRoot };
    }
    return locateOnDisk(path);
  };

  const groups = new Map<string, RepoGroup>();
  const add = ({ root, repo, path }: LocatedPath) => {
    const group = groups.get(repo) ?? { repo, paths: new Map(), read: new Map() };
    groups.set(repo, group);
    if (!group.paths.has(path) && group.paths.size < maxPaths) group.paths.set(path, root);
  };
  for (const path of raw.touchedPaths) {
    const located = locate(path);
    if (located) add(located);
  }

  if (raw.ranCommands) {
    const roots = new Set([home.root, ...[...groups.values()].flatMap((group) => [...group.paths.values()])]);
    for (const root of roots) {
      if (deleted.has(root)) continue;
      const info = infoFor(root);
      for (const path of changedDuringSession(root, info.changedPaths, startedAt)) add({ root, repo: info.repo, path });
    }
  }
  // Earlier captures may have seen files that git no longer reports as changed. They are located again
  // because a record written before its files' checkouts were told apart holds paths from several repos.
  for (const prior of existing) {
    const group = groups.get(prior.repo);
    const root = group ? mainRoot(group) : prior.repo === home.repo ? home.root : undefined;
    if (!root) continue;
    for (const path of prior.paths) {
      const located = locate(join(root, path));
      if (located) add(located);
    }
  }

  // Files the session only read are recorded too, so a session that investigated without changing anything
  // is still found by the code it looked at. Reading a repo does not give it a record of its own, except
  // that a session with no changes gets its one record where it read: in the repo at `cwd` when it read
  // there, otherwise in the repo it read the most.
  const reads = new Map<string, Map<string, string>>();
  for (const path of raw.readPaths ?? []) {
    const located = locate(path);
    if (!located) continue;
    const inRepo = reads.get(located.repo) ?? new Map<string, string>();
    reads.set(located.repo, inRepo);
    if (inRepo.size < maxPaths) inRepo.set(located.path, located.root);
  }
  if (groups.size === 0) {
    const mostRead = [...reads].sort((a, b) => b[1].size - a[1].size)[0]?.[0];
    const repo = reads.has(home.repo) || !mostRead ? home.repo : mostRead;
    groups.set(repo, { repo, paths: new Map(), read: new Map() });
  }
  for (const group of groups.values()) {
    for (const [path, root] of reads.get(group.repo) ?? []) if (!group.paths.has(path)) group.read.set(path, root);
  }

  const ordered = [...groups.values()].sort(
    (a, b) => b.paths.size - a.paths.size || Number(b.repo === home.repo) - Number(a.repo === home.repo),
  );
  const gitOf: SessionFiles["gitOf"] = (group) => {
    const root = mainRoot(group) ?? home.root;
    const prior = existing.find((record) => record.repo === group.repo);
    if (deleted.has(root)) return { branch: prior?.branch, author: prior?.author ?? home.author };
    const info = infoFor(root);
    return { ...info, branch: info.branch ?? (info === home ? raw.branch : undefined) };
  };

  const roots = [...new Set(ordered.flatMap((group) => [...group.paths.values()]))];
  const base = roots.length === 1 ? roots[0]! : roots.length === 0 ? home.root : commonDir(roots);
  const owners: SessionFiles["owners"] = new Map();
  for (const group of ordered) {
    for (const [path, root] of group.paths) {
      const shown = roots.length === 1 ? path : normalizePath(relative(base, join(root, path)));
      owners.set(shown, { repo: group.repo, path });
    }
  }
  return { groups: ordered, gitOf, locate, base, owners };
}
