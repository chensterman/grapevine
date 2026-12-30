import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isTemporaryInstall } from "../src/self.ts";

const PACKAGE = join(import.meta.dir, "..");
const FIXTURE = join(PACKAGE, "..", "adapter-claude-code", "test", "fixtures", "session.jsonl");

setDefaultTimeout(60_000);

const home = realpathSync(mkdtempSync(join(tmpdir(), "grapevine-package-")));
const modules = join(home, "install", "node_modules");
const installed = join(modules, "@chensterman", "grapevine");
const link = join(home, "bin", "grapevine");
const env = {
  HOME: home,
  GRAPEVINE_HOME: join(home, ".grapevine"),
  PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
};

function run(command: string[], cwd = home) {
  const result = Bun.spawnSync(command, { cwd, env, stdin: "ignore" });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

// Lays the packed tarball out as `bun add -g` does, with this repo's copies of its dependencies in place
// of downloads. The workspace's own packages are not linked, so a missing one fails here.
beforeAll(() => {
  const packed = run([process.execPath, "pm", "pack", "--destination", home], PACKAGE);
  expect(packed.stderr).not.toContain("error");
  const tarball = readdirSync(home).find((name) => name.endsWith(".tgz"))!;
  mkdirSync(installed, { recursive: true });
  expect(run(["tar", "xzf", join(home, tarball), "--strip-components=1", "-C", installed]).code).toBe(0);
  const { dependencies } = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  for (const name of Object.keys(dependencies)) {
    mkdirSync(dirname(join(modules, name)), { recursive: true });
    symlinkSync(dirname(findPackage(name)), join(modules, name));
  }
  mkdirSync(dirname(link));
  symlinkSync(join(installed, "dist", "main.js"), link);
});

function findPackage(name: string): string {
  for (let dir = PACKAGE; dir !== dirname(dir); dir = dirname(dir)) {
    const file = join(dir, "node_modules", name, "package.json");
    if (existsSync(file)) return realpathSync(file);
  }
  throw new Error(`${name} is not installed`);
}

describe("the packed package", () => {
  test("holds only the build, the readme, and the license", () => {
    expect(readdirSync(installed).sort()).toEqual(["LICENSE", "README.md", "dist", "package.json"]);
    expect(readdirSync(join(installed, "dist"))).toEqual(["main.js"]);
    expect(readFileSync(join(installed, "dist", "main.js"), "utf8")).not.toContain(join(PACKAGE, "..", ".."));
  });

  test("points hooks and MCP config at the installed copy", () => {
    const { code, stdout } = run([link, "init", "--cursor"]);
    expect(code).toBe(0);
    expect(stdout).toContain("grapevine MCP server");
    const main = join(installed, "dist", "main.js");
    const mcp = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers.grapevine;
    expect([mcp.command, ...mcp.args]).toEqual([process.execPath, main, "mcp"]);
    expect(readFileSync(join(home, ".cursor", "hooks.json"), "utf8")).toContain(main);
  });

  test("exports and previews a session", () => {
    const transcript = join(home, "session.jsonl");
    writeFileSync(transcript, readFileSync(FIXTURE, "utf8").replaceAll("/work/app", home));
    expect(run([link, "export", "--transcript", transcript, "--out", join(home, "chat.jsonl")]).code).toBe(0);
    const { code, stdout } = run([link, "preview", "--transcript", transcript, "--json"]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout).manifest.schema).toBe("grapevine.share/v1");
  });

  test("answers over MCP", async () => {
    const server = Bun.spawn([link, "mcp"], { cwd: home, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    const params = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } };
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params })}\n`);
    server.stdin.flush();
    const { value } = await server.stdout.getReader().read();
    server.kill();
    expect(new TextDecoder().decode(value)).toContain('"name":"grapevine"');
  });
});

test("tells a bunx or npx copy from an installed one", () => {
  expect(isTemporaryInstall(["bun", "/home/dev/.bun/install/cache/.bunx-1000/@chensterman/grapevine/node_modules/x/dist/main.js"])).toBe(true);
  expect(isTemporaryInstall(["bun", "/tmp/bunx-1000-@chensterman/grapevine/node_modules/x/dist/main.js"])).toBe(true);
  expect(isTemporaryInstall(["bun", "/home/dev/.npm/_npx/ab12/node_modules/x/dist/main.js"])).toBe(true);
  expect(isTemporaryInstall(["bun", "/home/dev/.bun/install/global/node_modules/x/dist/main.js"])).toBe(false);
});
