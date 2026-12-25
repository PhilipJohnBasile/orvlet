// Run with: pnpm exec tsx --test tests/plugin-host-api-row340.test.ts
// Row 340 composed acceptance (specs/plugin-surfaces.md): one synthetic plugin
// (tests/fixtures/plugin-host-api-row340) registers a UI (a counter panel and a view for its tool),
// a loopback route and uses its own database. Through the real owners — the Local Host's plugin
// service with its database helper process, and the agent's extension host — the panel's counter and
// a database row persist through a restarted Host, the view is offered for the plugin's tool and gets
// its redacted result, and the route answers on 127.0.0.1 only with its token and writes a row the
// panel then reads through the Host. The rendered sandbox page is covered by the UI tests and the
// opt-in Electron run (tests/plugin-host-api-row340-electron.test.ts).
import assert from "node:assert/strict";
import { request } from "node:http";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createPluginManagementService } from "../packages/services/src/plugins/pluginManagementService.js";
import { createPluginDatabaseHelper, pluginDatabasePath } from "../packages/shared/src/node/pluginDatabase.js";
import { pluginViewsForTool, redactPluginViewData } from "../packages/shared/src/plugin-surfaces.js";
import { loadSessionExtensions } from "../apps/orvlet-cli/packages/bootstrap/src/extensions/index.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/plugin-host-api-row340/", import.meta.url));
const PLUGIN_ID = "host-api-demo@local-fixture";
const CANARY = `ghp_${"A".repeat(36)}`;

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

test("one plugin registers a panel, a view, a route and uses its database through the real owners", { timeout: 90_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-host-api-340-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const workspacePath = join(root, "project");
  const pluginRoot = join(root, "plugin");
  await mkdir(workspacePath, { recursive: true });
  await mkdir(join(home, ".orvlet", "extensions"), { recursive: true });
  await cp(FIXTURE, pluginRoot, { recursive: true });
  // The Host's folder for a data folder of `home` (packages/services/src/node.ts) and the agent's
  // view of it (`pluginStorageRootFromEnv`) are the same.
  const storageRoot = join(home, ".orvlet", "plugin-storage", "v1");
  const plugin = { id: PLUGIN_ID, name: "host-api-demo", rootPath: pluginRoot, enabled: true, packageStatus: "installed", mcpServerNames: [] };
  const startHost = () => {
    const helper = createPluginDatabaseHelper();
    t.after(() => helper.stop());
    const service = createPluginManagementService({
      orvletAgentService: { listPlugins: async () => ({ plugins: [plugin], nonPluginMcpServerNames: [] }) } as never,
      pluginStorageRootDir: () => storageRoot,
      userMcpServerNames: async () => [],
      pluginDatabaseHelper: helper,
    });
    return { helper, service };
  };
  const workspace = { workspacePath };
  const counter = { kind: "panel" as const, id: "counter" };

  // The task's extensions load in the agent: the plugin's route and tool.
  const session = await loadSessionExtensions({
    env: { HOME: home },
    workspacePath,
    plugins: [{ id: PLUGIN_ID, rootPath: pluginRoot, enabled: true }],
    sessionId: "task-340",
  });
  let sessionDisposed = false;
  t.after(() => {
    if (!sessionDisposed) session.dispose();
  });

  // The Host offers the plugin's UI: the counter panel (storage and database) and the notes view.
  let host = startHost();
  const surfaces = (await host.service.listPluginSurfaces!(workspace)).surfaces;
  assert.deepEqual(
    surfaces.map(({ kind, id, title, tools, capabilities, error }) => ({ kind, id, title, tools, capabilities, error })),
    [
      { kind: "panel", id: "counter", title: "Host API counter", tools: undefined, capabilities: ["storage", "database"], error: undefined },
      { kind: "view", id: "notes", title: "Notes view", tools: ["ext__bridge__notes"], capabilities: [], error: undefined },
    ],
  );
  const panelPage = await host.service.readPluginSurface!({ ...workspace, pluginId: PLUGIN_ID, kind: "panel", id: "counter" });
  assert.match(panelPage.html, /orvlet_storage_set/u);
  assert.deepEqual(panelPage.capabilities, ["storage", "database"]);

  // The panel's two clicks on "Add one" and its first notes query, as the bridge sends them.
  const storage = (request: unknown) => host.service.pluginStorage!({ ...workspace, pluginId: PLUGIN_ID, surface: counter, request });
  const database = (request: unknown) => host.service.pluginDatabase!({ ...workspace, pluginId: PLUGIN_ID, surface: counter, request });
  assert.deepEqual(await storage({ op: "get", key: "count" }), { found: false });
  await storage({ op: "set", key: "count", value: 1 });
  await storage({ op: "set", key: "count", value: 2 });
  await database({ op: "exec", sql: "CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)" });
  assert.deepEqual(await database({ op: "query", sql: "SELECT body FROM notes ORDER BY id" }), { columns: ["body"], rows: [], truncated: false });

  // A local program posts notes to the route on 127.0.0.1 with the token from the private discovery file.
  const routesFolder = join(home, ".orvlet", "v2", "run", "plugin-routes");
  const [pluginFolder] = await readdir(routesFolder);
  const [discoveryName] = await readdir(join(routesFolder, pluginFolder!));
  const discoveryFile = join(routesFolder, pluginFolder!, discoveryName!);
  assert.equal((await stat(discoveryFile)).mode & 0o777, 0o600);
  const discovery = JSON.parse(await readFile(discoveryFile, "utf8")) as { pluginId: string; url: string; token: string; routes: unknown[] };
  assert.equal(discovery.pluginId, PLUGIN_ID);
  assert.match(discovery.url, /^http:\/\/127\.0\.0\.1:\d+$/u);
  assert.deepEqual(discovery.routes, [
    { method: "POST", path: "/notes" },
    { method: "GET", path: "/notes" },
  ]);
  const port = new URL(discovery.url).port;
  const auth = { Authorization: `Bearer ${discovery.token}`, Host: `127.0.0.1:${port}`, "Content-Type": "text/plain" };
  assert.equal((await call(`${discovery.url}/notes`, { method: "POST", headers: { Host: `127.0.0.1:${port}` }, body: "no token" })).status, 401);
  assert.equal((await call(`${discovery.url}/notes`, { method: "POST", headers: { ...auth, Origin: "https://example.com" }, body: "web page" })).status, 403);
  assert.equal((await call(`${discovery.url}/notes`, { method: "POST", headers: { ...auth, Host: `rebinding.example:${port}` }, body: "rebinding" })).status, 403);
  assert.deepEqual(await call(`${discovery.url}/notes`, { method: "POST", headers: auth, body: "Buy milk" }), { status: 201, body: JSON.stringify({ id: 1 }) });
  assert.deepEqual(await call(`${discovery.url}/notes`, { method: "POST", headers: auth, body: `deploy key ${CANARY}` }), {
    status: 201,
    body: JSON.stringify({ id: 2 }),
  });

  // The panel reads what the route stored, through the Host, from its own plugin's database.
  assert.deepEqual((await database({ op: "query", sql: "SELECT body FROM notes ORDER BY id" })) as unknown, {
    columns: ["body"],
    rows: [{ body: "Buy milk" }, { body: `deploy key ${CANARY}` }],
    truncated: false,
  });

  // The view is offered for the plugin's own tool row and gets that call's result with secrets removed.
  const [tool] = session.port.tools().filter((candidate) => candidate.modelName === "ext__bridge__notes");
  assert.ok(tool, "the plugin's tool is offered to the task");
  assert.deepEqual(pluginViewsForTool(surfaces, tool.modelName).map((view) => view.id), ["notes"]);
  assert.deepEqual(pluginViewsForTool(surfaces, "Bash"), []);
  const result = await tool.invoke({}, { cwd: workspacePath, workspaceRoot: workspacePath, sessionId: "task-340", signal: new AbortController().signal });
  assert.equal(result.isError, false);
  const viewData = redactPluginViewData({}, String(result.content));
  assert.match(viewData.resultText ?? "", /Buy milk/u);
  assert.equal(viewData.resultText?.includes(CANARY), false, "the view never sees the secret");
  const viewPage = await host.service.readPluginSurface!({ ...workspace, pluginId: PLUGIN_ID, kind: "view", id: "notes" });
  assert.match(viewPage.html, /ui\/notifications\/tool-result/u);
  assert.deepEqual(viewPage.capabilities, []);
  await assert.rejects(
    host.service.pluginDatabase!({ ...workspace, pluginId: PLUGIN_ID, surface: { kind: "view", id: "notes" }, request: { op: "query", sql: "SELECT 1" } }),
    /did not declare database/u,
    "the view declared nothing, so it cannot read the database",
  );

  // Reload: a restarted Host (new service and helper) still has the counter and the notes.
  host.helper.stop();
  host = startHost();
  assert.deepEqual(await storage({ op: "get", key: "count" }), { found: true, value: 2 });
  assert.deepEqual(((await database({ op: "query", sql: "SELECT count(*) AS n FROM notes" })) as { rows: unknown[] }).rows, [{ n: 2 }]);
  assert.equal((await stat(pluginDatabasePath(storageRoot, PLUGIN_ID))).mode & 0o777, 0o600);

  // Ending the task closes the route and removes its discovery file; the data stays.
  session.dispose();
  sessionDisposed = true;
  await new Promise((resolve) => setTimeout(resolve, 200));
  await assert.rejects(readFile(discoveryFile, "utf8"));
  await assert.rejects(call(`${discovery.url}/notes`, { headers: auth }));
  assert.deepEqual(((await database({ op: "query", sql: "SELECT count(*) AS n FROM notes" })) as { rows: unknown[] }).rows, [{ n: 2 }]);
});
