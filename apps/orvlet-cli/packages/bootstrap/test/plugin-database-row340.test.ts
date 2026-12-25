// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/plugin-database-row340.test.ts
// Row 340 (specs/extensions.md "The API"; specs/plugin-surfaces.md "Plugin database" and "HTTP
// routes"): a plugin extension uses its plugin's own SQLite database through `orvlet.database`, the
// same file the Host's helper opens for the plugin's surfaces; a route stores what a local program
// posts and a tool reads it; a user extension has no plugin database; the statement rule applies in
// the agent too; an endless statement runs in the agent's helper and is stopped after 5 seconds
// without blocking the agent; and Settings' listing names the plugin extension's routes.
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createPluginDatabaseHelper,
  PLUGIN_DATABASE_TIMED_OUT,
  pluginDatabasePath,
  pluginStorageRootFromEnv,
} from "@orvlet/shared/node/plugin-database";
import { PLUGIN_DATABASE_NOT_A_PLUGIN, type PluginDatabaseQueryResult } from "@orvlet/shared/plugin-surfaces";
import { listWorkspaceExtensions, loadSessionExtensions, readExtensionErrors } from "../src/extensions/index.ts";

const PLUGIN_EXTENSION = `
export default async function (orvlet: any) {
  // Idempotent schema while loading (Settings' listing runs this too).
  await orvlet.database.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  orvlet.registerRoute({
    method: "POST",
    path: "/notes",
    handler: async (req: any) => {
      const result = await orvlet.database.exec("INSERT INTO notes (body) VALUES (?)", [req.body]);
      return { status: 201, body: { id: result.lastInsertRowid } };
    },
  });
  orvlet.registerRoute({
    method: "GET",
    path: "/notes",
    handler: async () => ({ body: (await orvlet.database.query("SELECT id, body FROM notes ORDER BY id")).rows }),
  });
  orvlet.registerTool({
    name: "notes",
    description: "Lists the notes local programs posted.",
    inputSchema: { type: "object", properties: {} },
    rating: "read",
    handler: async () => ({ content: JSON.stringify((await orvlet.database.query("SELECT body FROM notes ORDER BY id")).rows) }),
  });
  orvlet.registerTool({
    name: "spin",
    description: "Runs a query that never ends.",
    inputSchema: { type: "object", properties: {} },
    rating: "read",
    timeoutMs: 30000,
    handler: async () => {
      try {
        await orvlet.database.query("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) AS n FROM c");
        return "finished";
      } catch (error: any) {
        return { content: error.message, isError: true };
      }
    },
  });
  orvlet.registerTool({
    name: "attach",
    description: "Tries to reach another file.",
    inputSchema: { type: "object", properties: {} },
    rating: "read",
    handler: async () => {
      try {
        await orvlet.database.exec("ATTACH DATABASE '/tmp/elsewhere.db' AS other");
        return "attached";
      } catch (error: any) {
        return { content: error.message, isError: true };
      }
    },
  });
}
`;

const USER_EXTENSION = `
export default async function (orvlet: any) {
  await orvlet.database.query("SELECT 1");
}
`;

function call(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = request(
      { host: "127.0.0.1", port: target.port, path: target.pathname, method: options.method ?? "GET", headers: options.headers ?? {} },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function fixture(t: test.TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-plugin-db-ext-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(root, "project");
  const plugin = join(root, "plugin");
  await mkdir(join(home, ".orvlet", "extensions"), { recursive: true });
  await mkdir(project, { recursive: true });
  await mkdir(join(plugin, "extensions"), { recursive: true });
  await writeFile(join(plugin, "extensions", "bridge.ts"), PLUGIN_EXTENSION);
  return { root, home, project, plugin, env: { HOME: home } as NodeJS.ProcessEnv };
}

test("the agent resolves the Host's plugin storage folder", () => {
  assert.equal(pluginStorageRootFromEnv({ HOME: "/Users/someone" }), join("/Users/someone", ".orvlet", "plugin-storage", "v1"));
  assert.equal(
    pluginStorageRootFromEnv({ HOME: "/Users/someone", ORVLET_DATA_BASE_DIR: "/Volumes/Data" }),
    join("/Volumes/Data", ".orvlet", "plugin-storage", "v1"),
  );
});

test("a plugin extension's route stores into the plugin database that its tool and the Host read", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const pluginId = "notes@local";
  const session = await loadSessionExtensions({
    env: f.env,
    workspacePath: f.project,
    plugins: [{ id: pluginId, rootPath: f.plugin, enabled: true }],
    sessionId: "session-db",
  });
  t.after(() => session.dispose());
  assert.deepEqual(readExtensionErrors(`plugin:${pluginId}:bridge`), [], "the extension loaded and created its table");

  // A local program finds the route and its token in the private discovery file.
  const folder = join(f.home, ".orvlet", "v2", "run", "plugin-routes");
  const [pluginFolder] = await readdir(folder);
  const [file] = await readdir(join(folder, pluginFolder!));
  const discovery = JSON.parse(await readFile(join(folder, pluginFolder!, file!), "utf8")) as { url: string; token: string };
  const port = new URL(discovery.url).port;
  const auth = { Authorization: `Bearer ${discovery.token}`, Host: `127.0.0.1:${port}` };
  assert.equal((await call(`${discovery.url}/notes`, { method: "POST", headers: { Host: `127.0.0.1:${port}` }, body: "no token" })).status, 401);
  assert.deepEqual(await call(`${discovery.url}/notes`, { method: "POST", headers: { ...auth, "Content-Type": "text/plain" }, body: "from a companion app" }), {
    status: 201,
    body: JSON.stringify({ id: 1 }),
  });
  assert.deepEqual(JSON.parse((await call(`${discovery.url}/notes`, { headers: auth })).body), [{ id: 1, body: "from a companion app" }]);

  // The extension's tool reads the same rows.
  const tools = Object.fromEntries(session.port.tools().map((tool) => [tool.name, tool]));
  const context = { cwd: f.project, workspaceRoot: f.project, sessionId: "session-db", signal: new AbortController().signal };
  assert.deepEqual(await tools.notes!.invoke({}, context), { isError: false, content: JSON.stringify([{ body: "from a companion app" }]) });
  // The statement rule applies in the agent too: no other file can be attached.
  const attached = await tools.attach!.invoke({}, context);
  assert.equal(attached.isError, true);
  assert.match(String(attached.content), /runs only SELECT/u);

  // The Host's helper opens the same file for the plugin's surfaces.
  const helper = createPluginDatabaseHelper({ timeoutMs: 5_000 });
  t.after(() => helper.stop());
  const databaseFile = pluginDatabasePath(join(f.home, ".orvlet", "plugin-storage", "v1"), pluginId);
  const seen = (await helper.run(databaseFile, { op: "query", sql: "SELECT body FROM notes" })) as PluginDatabaseQueryResult;
  assert.deepEqual(seen.rows, [{ body: "from a companion app" }]);
  // And what a surface writes, the route answers.
  await helper.run(databaseFile, { op: "exec", sql: "INSERT INTO notes (body) VALUES ('from the panel')" });
  assert.deepEqual(JSON.parse((await call(`${discovery.url}/notes`, { headers: auth })).body).map((row: { body: string }) => row.body), [
    "from a companion app",
    "from the panel",
  ]);
});

test("an extension's endless statement runs in the agent's helper: stopped after 5 s, the agent keeps running", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const session = await loadSessionExtensions({
    env: f.env,
    workspacePath: f.project,
    plugins: [{ id: "spin@local", rootPath: f.plugin, enabled: true }],
    sessionId: "session-spin",
  });
  t.after(() => session.dispose());
  const spin = session.port.tools().find((tool) => tool.name === "spin");
  assert.ok(spin);
  let ticks = 0;
  const ticker = setInterval(() => (ticks += 1), 50);
  const started = Date.now();
  const result = await spin.invoke({}, { cwd: f.project, workspaceRoot: f.project, sessionId: "session-spin", signal: new AbortController().signal });
  clearInterval(ticker);
  const elapsed = Date.now() - started;
  assert.deepEqual(result, { isError: true, content: PLUGIN_DATABASE_TIMED_OUT });
  assert.ok(elapsed >= 4_500 && elapsed < 15_000, `stopped after ${elapsed} ms`);
  assert.ok(ticks >= 50, `the agent's event loop kept running (${ticks} ticks)`);
});

test("a user extension has no plugin database", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.home, ".orvlet", "extensions", "user.ts"), USER_EXTENSION);
  const session = await loadSessionExtensions({ env: f.env, workspacePath: f.project, plugins: [], sessionId: "s" });
  session.dispose();
  assert.match(JSON.stringify(readExtensionErrors("user:user")), new RegExp(PLUGIN_DATABASE_NOT_A_PLUGIN.replace(".", "\\.")));
  await assert.rejects(readdir(join(f.home, ".orvlet", "plugin-storage")), "nothing was created for it");
});

test("Settings' listing names a plugin extension's routes", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.home, ".orvlet", "extensions", "plain.ts"), 'export default (o: any) => o.registerContextProvider("p", () => "x");');
  const listed = await listWorkspaceExtensions({
    env: f.env,
    workspacePath: f.project,
    plugins: [{ id: "notes@local", rootPath: f.plugin, enabled: true }],
  });
  const bridge = listed.extensions.find((extension) => extension.id === "plugin:notes@local:bridge");
  assert.equal(bridge?.status, "loaded");
  assert.deepEqual(bridge?.routes, [
    { method: "POST", path: "/notes" },
    { method: "GET", path: "/notes" },
  ]);
  const plain = listed.extensions.find((extension) => extension.id === "user:plain");
  assert.equal(plain?.routes, undefined, "no routes field without routes");
  assert.equal(JSON.stringify(listed).includes("token"), false, "the listing never carries a token");
});
