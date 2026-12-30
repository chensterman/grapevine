import { chmodSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Names in a folder, or paths below it when `recursive`. Empty when the folder is missing. */
export function listFolder(dir: string, options: { recursive?: boolean } = {}): string[] {
  try {
    return readdirSync(dir, { recursive: options.recursive ?? false, encoding: "utf8" });
  } catch {
    return [];
  }
}

/** The most recently written of the paths that exist and are files. */
export function newestFile(paths: string[]): string | undefined {
  let newest: { path: string; at: number } | undefined;
  for (const path of paths) {
    const stats = statSync(path, { throwIfNoEntry: false });
    if (stats?.isFile() && (!newest || stats.mtimeMs > newest.at)) newest = { path, at: stats.mtimeMs };
  }
  return newest?.path;
}

/**
 * Writes a file only its owner can read. It is written aside and renamed into place, so it is never
 * readable by others, never half written, and never written through a link left at `path`.
 */
export function writePrivateFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}
