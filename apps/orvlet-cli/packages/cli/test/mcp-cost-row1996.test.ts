// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/mcp-cost-row1996.test.ts
// `orvlet mcp cost` (specs/mcp-cli-token-cost.md): a fixture stdio MCP server and fake CLI scripts
// on a temporary PATH; no network.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { runMcpConfigCommand } from "../src/mcp-config/command.ts";
import { equivalentCli, isLoopbackUrl } from "../src/mcp-config/cost.ts";

const FIXTURE = resolve(import.meta.dirname, "../../adapters/test/fixtures/mcp-inspect-fixture-server.mjs");
const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

async function setup(serverName: string, entryOverride: Record<string, unknown> = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-mcp-cost-")));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  await mkdir(bin, { recursive: true });
  const userFile = join(home, ".orvlet", "cli", "config.json");
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  const entry = { type: "stdio", command: process.execPath, args: [FIXTURE], ...entryOverride };
  await writeFile(userFile, JSON.stringify({ mcp: { servers: { [serverName]: entry } } }, null, 2));
  const fakeCli = async (name: string, help: string) => {
    const path = join(bin, name);
    await writeFile(path, `#!/bin/sh\ncat <<'EOF'\n${help}\nEOF\nexit 2\n`);
    await chmod(path, 0o755);
  };
  const run = async (...argv: string[]) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    let err = "";
    stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
    const code = await runMcpConfigCommand({ argv, stdout, stderr, env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` }, cwd: home, version: "test" });
    return { code, stdout: out, stderr: err };
  };
  return { run, fakeCli, userFile };
}

test("a cheaper installed CLI makes the server redundant, suggests disabling, and changes nothing", async () => {
  const { run, fakeCli, userFile } = await setup("tools");
  await fakeCli("fakecli", "usage: fakecli <command>");
  const before = await readFile(userFile, "utf8");
  const result = await run("cost", "tools", "--cli", "fakecli", "--json");
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout) as Record<string, unknown>;
  assert.equal(report.server, "tools");
  assert.equal(report.tools, 2);
  assert.ok((report.schemaTokens as number) > 10);
  assert.equal(report.cli, "fakecli");
  assert.equal(report.cliInstalled, true);
  assert.ok((report.cliHelpTokens as number) < (report.schemaTokens as number));
  assert.equal(report.verdict, "redundant");
  assert.match(String(report.suggestion), /"enabled": false/);
  assert.match(String(report.suggestion), /orvlet mcp remove tools --scope user/);
  assert.equal((report.largestTools as unknown[]).length, 2);
  assert.equal(await readFile(userFile, "utf8"), before);
  const text = await run("cost", "tools", "--cli", "fakecli");
  assert.match(text.stdout, /Verdict: redundant/);
});

test("a CLI whose help is larger than the schemas keeps the server", async () => {
  const { run, fakeCli } = await setup("tools");
  await fakeCli("bigcli", Array.from({ length: 400 }, (_, index) => `  bigcli subcommand-${index} does something quite detailed`).join("\n"));
  const result = JSON.parse((await run("cost", "tools", "--cli", "bigcli", "--json")).stdout) as Record<string, unknown>;
  assert.equal(result.verdict, "keep");
  assert.equal(result.suggestion, undefined);
});

test("a CLI that is not installed keeps the server", async () => {
  const { run } = await setup("tools");
  const result = JSON.parse((await run("cost", "tools", "--cli", "no-such-cli-row1996", "--json")).stdout) as Record<string, unknown>;
  assert.equal(result.cliInstalled, false);
  assert.equal(result.verdict, "keep");
  assert.match((await run("cost", "tools", "--cli", "no-such-cli-row1996")).stdout, /not installed/);
});

test("a server named after a well-known CLI picks it without --cli", async () => {
  assert.equal(equivalentCli({ name: "github", entry: {} } as never), "gh");
  assert.equal(equivalentCli({ name: "x", entry: { command: "/usr/bin/docker-mcp" } } as never), "docker");
  assert.equal(equivalentCli({ name: "tools", entry: { command: "node" } } as never), undefined);
  const { run, fakeCli } = await setup("github");
  await fakeCli("gh", "gh: work with GitHub");
  const result = JSON.parse((await run("cost", "github", "--json")).stdout) as Record<string, unknown>;
  assert.equal(result.cli, "gh");
  assert.equal(result.verdict, "redundant");
});

test("remote URL servers are refused before any connection; loopback is recognised", async () => {
  assert.equal(isLoopbackUrl("http://127.0.0.1:9/mcp"), true);
  assert.equal(isLoopbackUrl("http://localhost/mcp"), true);
  assert.equal(isLoopbackUrl("http://[::1]:3000/mcp"), true);
  assert.equal(isLoopbackUrl("https://example.invalid/mcp"), false);
  assert.equal(isLoopbackUrl("http://127.evil.example/mcp"), false);
  const { run } = await setup("remote", { type: "http", url: "https://example.invalid/mcp", command: undefined, args: undefined });
  const result = await run("cost", "remote");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /uses no network/);
});

test("unknown servers, bad --cli values and missing names fail with exit 1", async () => {
  const { run } = await setup("tools");
  assert.equal((await run("cost", "missing")).code, 1);
  for (const bad of ["./x", "a b", "/bin/sh"]) {
    const result = await run("cost", "tools", "--cli", bad);
    assert.equal(result.code, 1, bad);
    assert.match(result.stderr, /bare command name/);
  }
  assert.equal((await run("cost")).code, 1);
});
