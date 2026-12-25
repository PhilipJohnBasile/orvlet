// Run with: pnpm exec tsx --test packages/services/test/pluginSurfaces.test.ts
// Plugin surfaces (specs/plugin-surfaces.md): panels and views of enabled plugins only, read from
// inside the plugin root, and each plugin's own storage file.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPluginManagementService } from "../src/plugins/pluginManagementService.js";
import { pluginStoragePath } from "../src/plugins/pluginSurfaces.js";

async function fixture(
  t: test.TestContext,
  userMcp: readonly string[] | null = [],
  otherMcp: string[] = [],
  agentMcp: string[] | null = [],
) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-plugin-surfaces-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const counter = join(base, "plugins", "counter");
  const other = join(base, "plugins", "other");
  await mkdir(join(counter, "panels"), { recursive: true });
  await mkdir(join(counter, "views"), { recursive: true });
  await mkdir(join(other, "panels"), { recursive: true });
  await writeFile(join(counter, "panels", "board.html"), "<html><head><title> Counter   board </title></head><body>1</body></html>");
  await writeFile(join(counter, "panels", "Bad_Name.html"), "<p>no</p>");
  await writeFile(join(counter, "views", "plot.json"), JSON.stringify({ title: "Plot", entry: "plot.html", tools: ["ext__charts__*"] }));
  await writeFile(join(counter, "views", "plot.html"), "<p>plot</p>");
  await writeFile(join(counter, "views", "wild.json"), JSON.stringify({ title: "Everything", entry: "plot.html", tools: ["*"] }));
  await writeFile(join(counter, "views", "gone.json"), JSON.stringify({ title: "Gone", entry: "missing.html", tools: ["ext__charts__x"] }));
  // Views may only show the plugin's own tools: its extension `charts` and its MCP server `weather.api`.
  await mkdir(join(counter, "extensions"), { recursive: true });
  await writeFile(join(counter, "extensions", "charts.ts"), "export default () => {};\n");
  await writeFile(join(counter, "views", "forecast.json"), JSON.stringify({ title: "Forecast", entry: "plot.html", tools: ["mcp__weather_api__forecast"] }));
  await writeFile(join(counter, "views", "shell.json"), JSON.stringify({ title: "Shell", entry: "plot.html", tools: ["Bash"] }));
  await writeFile(join(counter, "views", "prefix.json"), JSON.stringify({ title: "Prefix", entry: "plot.html", tools: ["B*"] }));
  await writeFile(join(counter, "views", "anymcp.json"), JSON.stringify({ title: "Any MCP", entry: "plot.html", tools: ["mcp__*"] }));
  await writeFile(join(counter, "views", "foreign.json"), JSON.stringify({ title: "Foreign", entry: "plot.html", tools: ["ext__charts__*", "mcp__mail__read"] }));
  await writeFile(join(base, "secret.html"), "<p>outside</p>");
  await symlink(join(base, "secret.html"), join(counter, "panels", "leak.html"));
  await writeFile(join(other, "panels", "big.html"), "x".repeat(512 * 1024 + 1));
  await writeFile(join(other, "panels", "notes.html"), "<title>Notes</title>");
  const plugins = [
    { id: "counter@local", name: "Counter", rootPath: counter, enabled: true, packageStatus: "installed", mcpServerNames: ["weather.api"] },
    { id: "other@local", name: "Other", rootPath: other, enabled: true, packageStatus: "installed", mcpServerNames: otherMcp },
    { id: "off@local", name: "Off", rootPath: other, enabled: false, packageStatus: "installed" },
  ];
  const storageRoot = join(base, "storage");
  const service = createPluginManagementService({
    orvletAgentService: {
      listPlugins: async () => ({ plugins, ...(agentMcp ? { nonPluginMcpServerNames: agentMcp } : {}) }),
    } as never,
    pluginStorageRootDir: () => storageRoot,
    ...(userMcp ? { userMcpServerNames: async () => userMcp } : {}),
  });
  return { base, service, storageRoot, target: { workspacePath: base } };
}

test("surfaces: panels and views of enabled plugins, with errors instead of unsafe or invalid files", async (t) => {
  const { service, target } = await fixture(t);
  const { surfaces } = await service.listPluginSurfaces!(target as never);
  const byKey = new Map(surfaces.map((surface) => [`${surface.pluginId}:${surface.kind}:${surface.id}`, surface]));
  assert.equal(byKey.get("counter@local:panel:board")?.title, "Counter board");
  assert.equal(byKey.has("counter@local:panel:Bad_Name"), false, "ids must match the pattern");
  assert.match(byKey.get("counter@local:panel:leak")?.error ?? "", /leaves the plugin folder/);
  assert.deepEqual(byKey.get("counter@local:view:plot")?.tools, ["ext__charts__*"]);
  assert.match(byKey.get("counter@local:view:wild")?.error ?? "", /invalid/);
  assert.match(byKey.get("counter@local:view:gone")?.error ?? "", /does not exist/);
  assert.deepEqual(byKey.get("counter@local:view:forecast")?.tools, ["mcp__weather_api__forecast"], "its own MCP server");
  for (const [id, pattern] of [["shell", "Bash"], ["prefix", "B\\*"], ["anymcp", "mcp__\\*"], ["foreign", "mcp__mail__read"]]) {
    assert.match(
      byKey.get(`counter@local:view:${id}`)?.error ?? "",
      new RegExp(`only show its own plugin's tools \\(${pattern}\\)`),
      `${id} is refused`,
    );
  }
  await assert.rejects(
    service.readPluginSurface!({ ...target, pluginId: "counter@local", kind: "view", id: "shell" } as never),
    /own plugin's tools/,
  );
  assert.match(byKey.get("other@local:panel:big")?.error ?? "", /larger than 512 KiB/);
  assert.equal(surfaces.some((surface) => surface.pluginId === "off@local"), false, "disabled plugins offer nothing");

  const panel = await service.readPluginSurface!({ ...target, pluginId: "counter@local", kind: "panel", id: "board" } as never);
  assert.match(panel.html, /Counter/);
  const view = await service.readPluginSurface!({ ...target, pluginId: "counter@local", kind: "view", id: "plot" } as never);
  assert.equal(view.html, "<p>plot</p>");
  await assert.rejects(service.readPluginSurface!({ ...target, pluginId: "counter@local", kind: "panel", id: "leak" } as never), /leaves the plugin/);
  await assert.rejects(service.readPluginSurface!({ ...target, pluginId: "counter@local", kind: "panel", id: "../secret" } as never), /Unknown plugin surface/);
  await assert.rejects(service.readPluginSurface!({ ...target, pluginId: "off@local", kind: "panel", id: "big" } as never), /not enabled/);
});

test("storage: per plugin, private, limited", async (t) => {
  const { service, storageRoot, target } = await fixture(t);
  // Storage is reached through one of the plugin's own surfaces that declares it (the default).
  const surfaceOf: Record<string, { kind: "panel"; id: string }> = {
    "counter@local": { kind: "panel", id: "board" },
    "other@local": { kind: "panel", id: "notes" },
    "off@local": { kind: "panel", id: "notes" },
  };
  const call = (pluginId: string, request: unknown) =>
    service.pluginStorage!({ ...target, pluginId, surface: surfaceOf[pluginId]!, request } as never);
  assert.deepEqual(await call("counter@local", { op: "get", key: "count" }), { found: false });
  assert.deepEqual(await call("counter@local", { op: "set", key: "count", value: 3 }), { ok: true });
  assert.deepEqual(await call("counter@local", { op: "set", key: "notes/a", value: { text: "hi" } }), { ok: true });
  assert.deepEqual(await call("counter@local", { op: "get", key: "count" }), { found: true, value: 3 });
  assert.deepEqual(await call("counter@local", { op: "list", prefix: "notes/" }), { keys: ["notes/a"] });
  assert.deepEqual(await call("other@local", { op: "get", key: "count" }), { found: false }, "plugins never share storage");
  assert.deepEqual(await call("counter@local", { op: "delete", key: "count" }), { deleted: true });
  assert.deepEqual(await call("counter@local", { op: "delete", key: "count" }), { deleted: false });
  const path = pluginStoragePath(storageRoot, "counter@local");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { version: 1, entries: { "notes/a": { text: "hi" } } });
  await assert.rejects(call("counter@local", { op: "set", key: "big", value: "y".repeat(1024 * 1024) }), /at most 1 MiB/);
  await assert.rejects(call("counter@local", { op: "drop", key: "x" }));
  await assert.rejects(call("counter@local", { op: "get", key: "" }));
  await assert.rejects(call("off@local", { op: "get", key: "x" }), /not enabled/);
});

test("a view's MCP tools are the installed plugin's own servers, never the user's or another plugin's", async (t) => {
  const forecast = async (userMcp: readonly string[] | null, otherMcp: string[] = [], agentMcp: string[] | null = []) => {
    const { service, target } = await fixture(t, userMcp, otherMcp, agentMcp);
    const { surfaces } = await service.listPluginSurfaces!(target as never);
    return surfaces.find((surface) => surface.pluginId === "counter@local" && surface.id === "forecast");
  };
  assert.deepEqual((await forecast([]))?.tools, ["mcp__weather_api__forecast"], "the plugin's own server");
  assert.match((await forecast(["weather.api"]))?.error ?? "", /own plugin's tools/u, "the user defines the same server");
  assert.match((await forecast(["weather_api"]))?.error ?? "", /own plugin's tools/u, "the same model-visible name");
  assert.match((await forecast([], ["weather api"]))?.error ?? "", /own plugin's tools/u, "another plugin, same model-visible name");
  assert.match((await forecast([], ["weather.api"]))?.error ?? "", /own plugin's tools/u, "another plugin declares it too");
  assert.match((await forecast(null))?.error ?? "", /own plugin's tools/u, "no reader: fail closed");
  assert.match(
    (await forecast([], [], ["weather.api"]))?.error ?? "",
    /own plugin's tools/u,
    "a nested project configuration (the agent's loader) defines it",
  );
  assert.match((await forecast([], [], null))?.error ?? "", /own plugin's tools/u, "an older agent without the list: fail closed");
});

test("file viewers: listed with their extensions, invalid ones with errors, HTML read inside the plugin", async (t) => {
  const { base, service, target } = await fixture(t);
  const viewers = join(base, "plugins", "counter", "viewers");
  await mkdir(viewers, { recursive: true });
  await writeFile(join(viewers, "table.json"), JSON.stringify({ title: "Table", entry: "table.html", extensions: [".csv", ".tsv", ".csv"] }));
  await writeFile(join(viewers, "table.html"), "<p>table</p>");
  await writeFile(join(viewers, "upper.json"), JSON.stringify({ title: "Upper", entry: "table.html", extensions: [".CSV"] }));
  await writeFile(join(viewers, "outside.json"), JSON.stringify({ title: "Outside", entry: "../panels/board.html", extensions: [".log"] }));
  await writeFile(join(viewers, "none.json"), JSON.stringify({ title: "None", entry: "missing.html", extensions: [".log"] }));
  const { surfaces } = await service.listPluginSurfaces!(target as never);
  const byId = new Map(surfaces.filter((surface) => surface.kind === "viewer").map((surface) => [surface.id, surface]));
  assert.deepEqual(byId.get("table")?.extensions, [".csv", ".tsv"]);
  assert.equal(byId.get("table")?.error, undefined);
  assert.match(byId.get("upper")?.error ?? "", /lowercase/);
  assert.match(byId.get("outside")?.error ?? "", /invalid/);
  assert.match(byId.get("none")?.error ?? "", /does not exist/);
  const { html } = await service.readPluginSurface!({ ...target, pluginId: "counter@local", kind: "viewer", id: "table" } as never);
  assert.equal(html, "<p>table</p>");
  await assert.rejects(
    service.readPluginSurface!({ ...target, pluginId: "off@local", kind: "viewer", id: "table" } as never),
    /not enabled/,
  );
});
