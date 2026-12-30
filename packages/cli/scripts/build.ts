import { chmodSync, copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "@chensterman/grapevine-core";
import cli from "../package.json";

/**
 * Builds the one package people install: grapevine's own packages in a single file. Third-party packages
 * stay real dependencies, so they arrive with their licenses and can be patched without a new release.
 */
const root = join(import.meta.dir, "../../..");
const out = join(import.meta.dir, "../dist");

if (cli.version !== VERSION) throw new Error(`packages/cli is ${cli.version} but VERSION in core is ${VERSION}`);

const ranges: Record<string, string> = cli.dependencies;
for (const folder of new Bun.Glob("packages/*/package.json").scanSync(root)) {
  const { name, dependencies = {} } = await Bun.file(join(root, folder)).json();
  for (const [dependency, range] of Object.entries<string>(dependencies)) {
    if (range.startsWith("workspace:") || ranges[dependency] === range) continue;
    throw new Error(`${name} needs ${dependency}@${range}; add the same range to packages/cli/package.json`);
  }
}

rmSync(out, { recursive: true, force: true });
const result = await Bun.build({
  entrypoints: [join(import.meta.dir, "../src/main.ts")],
  outdir: out,
  target: "bun",
  external: Object.keys(ranges).flatMap((name) => [name, `${name}/*`]),
});
if (!result.success) throw new AggregateError(result.logs, "build failed");
chmodSync(join(out, "main.js"), 0o755);
for (const file of ["README.md", "LICENSE"]) copyFileSync(join(root, file), join(import.meta.dir, "..", file));
