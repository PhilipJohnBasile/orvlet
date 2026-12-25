// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/mcp-config-command.test.ts
// `orvlet mcp add|remove|list|get|login` (specs/headless-cli.md, "MCP configuration"), in an
// isolated home: the files the app reads, folder trust for the project scope, never overwriting an
// invalid file, keeping other keys, and never printing secret values.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { runMcpConfigCommand } from "../src/mcp-config/command.ts";
import { parseMcpConfigCommand } from "../src/mcp-config/parse.ts";
import { loginRefusal } from "../src/mcp-config/login.ts";
import { createIsolatedHome, runCli } from "./headless-harness.ts";

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

async function isolated() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-mcp-config-")));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const run = async (...argv: string[]) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    let err = "";
    stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
    const code = await runMcpConfigCommand({ argv, stdout, stderr, env: { HOME: home }, cwd: project, version: "test" });
    return { code, stdout: out, stderr: err };
  };
  const userFile = join(home, ".orvlet", "cli", "config.json");
  const projectFile = join(project, ".orvlet", "config.json");
  const trust = async (decision: "trusted" | "untrusted") => {
    await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
    await writeFile(
      join(home, ".orvlet", "cli", "folder-trust.json"),
      JSON.stringify({ version: 1, migrated: true, folders: { [project]: { decision, decidedAt: 1, source: "settings" } } }),
    );
  };
  return { home, project, run, userFile, projectFile, trust };
}

test("add, list, get and remove in the user scope keep other keys and never print secrets", async () => {
  const { run, userFile } = await isolated();
  await mkdir(join(userFile, ".."), { recursive: true });
  await writeFile(userFile, JSON.stringify({ plugins: { enabledPlugins: { "a@b": true } }, mcp: { other: 1 } }));

  const add = await run("add", "docs", "--env", "API_KEY=super-secret-value", "--", "node", "server.js", "--port", "3");
  assert.equal(add.code, 0, add.stderr);
  const addUrl = await run("add", "remote", "--url", "https://mcp.example.invalid/mcp", "--header", "Authorization: Bearer hidden-token");
  assert.equal(addUrl.code, 0, addUrl.stderr);

  const stored = JSON.parse(await readFile(userFile, "utf8")) as Record<string, any>;
  assert.deepEqual(stored.plugins, { enabledPlugins: { "a@b": true } });
  assert.equal(stored.mcp.other, 1);
  assert.deepEqual(stored.mcp.servers.docs, {
    type: "stdio",
    command: "node",
    args: ["server.js", "--port", "3"],
    env: { API_KEY: "super-secret-value" },
  });
  assert.deepEqual(stored.mcp.servers.remote, {
    type: "http",
    url: "https://mcp.example.invalid/mcp",
    headers: { Authorization: "Bearer hidden-token" },
  });
  assert.equal((await stat(userFile)).mode & 0o077, 0);

  const list = await run("list");
  assert.equal(list.code, 0);
  assert.match(list.stdout, /docs\s+user\s+stdio\s+enabled\s+node server\.js --port 3/u);
  assert.match(list.stdout, /remote\s+user\s+http\s+enabled\s+https:\/\/mcp\.example\.invalid\/mcp/u);
  const get = await run("get", "docs");
  assert.match(get.stdout, /env: API_KEY=…/u);
  const getRemote = await run("get", "remote", "--json");
  assert.deepEqual(JSON.parse(getRemote.stdout).headerNames, ["Authorization"]);
  const listJson = await run("list", "--json");
  for (const output of [list.stdout, get.stdout, getRemote.stdout, listJson.stdout, add.stdout, add.stderr]) {
    assert.doesNotMatch(output, /super-secret-value|hidden-token/u);
  }

  const duplicate = await run("add", "docs", "--", "node", "other.js");
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.stderr, /already exists/u);

  const remove = await run("remove", "docs");
  assert.equal(remove.code, 0, remove.stderr);
  const after = JSON.parse(await readFile(userFile, "utf8")) as Record<string, any>;
  assert.equal(after.mcp.servers.docs, undefined);
  assert.ok(after.mcp.servers.remote);
  assert.equal((await run("remove", "docs")).code, 1);
});

test("the project scope needs folder trust for writes; reading does not", async () => {
  const { run, projectFile, trust } = await isolated();
  const refused = await run("add", "local", "--scope", "project", "--", "node", "x.js");
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /This folder is not trusted/u);
  await trust("untrusted");
  assert.equal((await run("add", "local", "--scope", "project", "--", "node", "x.js")).code, 1);
  await assert.rejects(readFile(projectFile, "utf8"));

  await trust("trusted");
  const added = await run("add", "local", "--scope", "project", "--", "node", "x.js");
  assert.equal(added.code, 0, added.stderr);
  assert.equal(JSON.parse(await readFile(projectFile, "utf8")).mcp.servers.local.command, "node");
  const list = await run("list", "--scope", "project");
  assert.match(list.stdout, /local\s+project\s+stdio/u);

  await trust("untrusted");
  assert.equal((await run("remove", "local", "--scope", "project")).code, 1);
  assert.equal((await run("list", "--scope", "project")).code, 0);
});

test("an invalid file is never overwritten", async () => {
  const { run, userFile } = await isolated();
  await mkdir(join(userFile, ".."), { recursive: true });
  await writeFile(userFile, "{ not json");
  const result = await run("add", "x", "--", "node", "x.js");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /is not valid JSON/u);
  assert.equal(await readFile(userFile, "utf8"), "{ not json");
  await writeFile(userFile, JSON.stringify({ mcp: { servers: [] } }));
  assert.equal((await run("add", "x", "--", "node", "x.js")).code, 1);
  assert.equal(await readFile(userFile, "utf8"), JSON.stringify({ mcp: { servers: [] } }));
});

test(".agents/mcp.json is shown when the .orvlet file has none, and adding names what it hides", async () => {
  const { home, run } = await isolated();
  await mkdir(join(home, ".agents"), { recursive: true });
  await writeFile(join(home, ".agents", "mcp.json"), JSON.stringify({ mcpServers: { legacy: { command: "legacy-server" } } }));
  const list = await run("list", "--scope", "user");
  assert.match(list.stdout, /legacy\s+user\s+stdio\s+enabled\s+legacy-server/u);
  assert.match((await run("get", "legacy")).stdout, /\.agents\/mcp\.json/u);
  const removeLegacy = await run("remove", "legacy");
  assert.equal(removeLegacy.code, 1);
  assert.match(removeLegacy.stderr, /which Orvlet only reads/u);
  const add = await run("add", "fresh", "--", "node", "fresh.js");
  assert.equal(add.code, 0);
  assert.match(add.stderr, /no longer uses: legacy/u);
});

test("argument validation", () => {
  assert.throws(() => parseMcpConfigCommand(["add", "bad name", "--", "x"]), /Server names/u);
  assert.throws(() => parseMcpConfigCommand(["add", "x"]), /Give --url/u);
  assert.throws(() => parseMcpConfigCommand(["add", "x", "--url", "ftp://host"]), /http or https/u);
  assert.throws(() => parseMcpConfigCommand(["add", "x", "--url", "https://h", "--", "node"]), /either --url/u);
  assert.throws(() => parseMcpConfigCommand(["add", "x", "--url", "https://h", "--env", "A=1"]), /only for command servers/u);
  assert.throws(() => parseMcpConfigCommand(["add", "x", "--header", "A: b", "--", "node"]), /only for URL servers/u);
  assert.throws(() => parseMcpConfigCommand(["add", "x", "--env", "=1", "--", "node"]), /KEY=VALUE/u);
  assert.throws(() => parseMcpConfigCommand(["add", "x", "--scope", "global", "--", "node"]), /--scope must be/u);
  assert.throws(() => parseMcpConfigCommand(["list", "--env", "A=1"]), /cannot be used with mcp list/u);
  assert.deepEqual(parseMcpConfigCommand(["add", "s", "--url", "https://h/sse", "--transport", "sse"]), {
    action: "add",
    name: "s",
    scope: "user",
    entry: { type: "sse", url: "https://h/sse" },
  });
});

test("login applies only to URL servers that can sign in", async () => {
  const record = (entry: Record<string, unknown>) => ({ name: "x", scope: "user" as const, file: "f", entry, fromAgentsFile: false });
  assert.match(loginRefusal(record({ type: "stdio", command: "node" })) ?? "", /command server/u);
  assert.match(loginRefusal(record({ type: "http", url: "https://h", headers: { Authorization: "x" } })) ?? "", /own Authorization/u);
  assert.match(
    loginRefusal(record({ type: "http", url: "https://h", oauth: { type: "client_credentials", clientId: "a", clientSecret: "b" } })) ?? "",
    /client credentials/u,
  );
  assert.equal(loginRefusal(record({ type: "http", url: "https://h" })), undefined);
  const { run } = await isolated();
  await run("add", "cmd", "--", "node", "x.js");
  const login = await run("login", "cmd");
  assert.equal(login.code, 1);
  assert.match(login.stderr, /only URL servers sign in/u);
  assert.equal((await run("login", "missing")).code, 1);
});

test("the built CLI routes `orvlet mcp` without loading the runtime and honors --cwd", async () => {
  const home = await createIsolatedHome();
  cleanups.push(home.cleanup);
  const add = await runCli(["mcp", "add", "viacli", "--", "node", "a.js"], { env: home.env, cwd: home.workspace });
  assert.equal(add.code, 0, add.stderr);
  const list = await runCli(["mcp", "list", "--json"], { env: home.env, cwd: home.workspace });
  assert.equal(JSON.parse(list.stdout).servers[0].name, "viacli");
  const project = await runCli(["mcp", "add", "p", "--scope", "project", "--cwd", home.workspace, "--", "node"], {
    env: home.env,
    cwd: home.home,
  });
  assert.equal(project.code, 1);
  assert.match(project.stderr, /not trusted/u);
});
