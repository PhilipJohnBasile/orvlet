// Run with: pnpm exec tsx --test packages/services/test/pluginSurfaceCapabilitiesRow1507.test.ts
// Row 1507 (specs/plugin-surfaces.md, "Declared capabilities" and "Lifecycle"): a plugin surface has
// only the host-mediated actions its plugin declared, the owning Host reads the declaration with the
// HTML and checks `storage` on every storage operation, nothing beyond the four capabilities can be
// declared, and a synthetic plugin panel can be installed, opened, reopened and removed with its
// plugin-owned state kept by the Host.
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createPluginManagementService,
  PLUGIN_SURFACE_STORAGE_UNDECLARED,
} from "../src/plugins/pluginManagementService.js";
import { pluginStoragePath } from "../src/plugins/pluginSurfaces.js";

// Row 340 added `database` to the declarable capabilities (specs/plugin-surfaces.md, "Plugin database").
const UNKNOWN = /can declare only storage, database, open-links and suggest-messages/u;

interface FixturePlugin {
  id: string;
  name: string;
  rootPath: string;
  enabled: boolean;
  packageStatus: string;
  mcpServerNames: string[];
}

async function host(t: test.TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-plugin-capabilities-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const plugins: FixturePlugin[] = [];
  const storageRoot = join(base, "data", "plugin-storage", "v1");
  const create = () =>
    createPluginManagementService({
      orvletAgentService: {
        listPlugins: async () => ({ plugins: [...plugins], nonPluginMcpServerNames: [] }),
      } as never,
      pluginStorageRootDir: () => storageRoot,
      userMcpServerNames: async () => [],
    });
  const target = { workspacePath: join(base, "workspace") };
  await mkdir(target.workspacePath);
  return { base, plugins, storageRoot, create, service: create(), target };
}

async function file(path: string, text: string) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
}

test("declarations: default storage, canonical order, and nothing beyond the four capabilities", async (t) => {
  const { base, plugins, service, target } = await host(t);
  const root = join(base, "plugins", "board");
  plugins.push({ id: "board@local", name: "Board", rootPath: root, enabled: true, packageStatus: "installed", mcpServerNames: [] });
  await file(join(root, "panels", "plain.html"), "<title>Plain</title>");
  await file(join(root, "panels", "all.html"), "<title>All</title>");
  await file(join(root, "panels", "all.json"), JSON.stringify({ capabilities: ["suggest-messages", "storage", "open-links"] }));
  await file(join(root, "panels", "none.html"), "<title>None</title>");
  await file(join(root, "panels", "none.json"), JSON.stringify({ capabilities: [] }));
  for (const forbidden of ["network", "tools", "ipc", "node", "files", "credentials"]) {
    await file(join(root, "panels", `ask-${forbidden}.html`), `<title>${forbidden}</title>`);
    await file(join(root, "panels", `ask-${forbidden}.json`), JSON.stringify({ capabilities: ["storage", forbidden] }));
  }
  await file(join(root, "panels", "twice.html"), "<title>Twice</title>");
  await file(join(root, "panels", "twice.json"), JSON.stringify({ capabilities: ["storage", "storage"] }));
  await file(join(root, "panels", "extra.html"), "<title>Extra</title>");
  await file(join(root, "panels", "extra.json"), JSON.stringify({ capabilities: [], network: true }));
  await file(join(root, "panels", "garbled.html"), "<title>Garbled</title>");
  await file(join(root, "panels", "garbled.json"), "{ capabilities: ");
  await file(join(root, "panels", "huge.html"), "<title>Huge</title>");
  await file(join(root, "panels", "huge.json"), JSON.stringify({ capabilities: [], pad: "x".repeat(16 * 1024) }));
  await file(join(base, "outside.json"), JSON.stringify({ capabilities: ["storage", "open-links", "suggest-messages"] }));
  await file(join(root, "panels", "escape.html"), "<title>Escape</title>");
  await symlink(join(base, "outside.json"), join(root, "panels", "escape.json"));
  await file(join(root, "views", "chart.json"), JSON.stringify({ title: "Chart", entry: "chart.html", tools: ["ext__charts__*"], capabilities: ["open-links"] }));
  await file(join(root, "views", "chart.html"), "<p>chart</p>");
  await file(join(root, "views", "fetcher.json"), JSON.stringify({ title: "Fetcher", entry: "chart.html", tools: ["ext__charts__*"], capabilities: ["network"] }));
  await file(join(root, "extensions", "charts.ts"), "export default () => {};\n");
  await file(join(root, "viewers", "table.json"), JSON.stringify({ title: "Table", entry: "table.html", extensions: [".csv"], capabilities: ["suggest-messages"] }));
  await file(join(root, "viewers", "table.html"), "<p>table</p>");

  const { surfaces } = await service.listPluginSurfaces!(target);
  const byKey = new Map(surfaces.map((surface) => [`${surface.kind}:${surface.id}`, surface]));
  assert.deepEqual(byKey.get("panel:plain")?.capabilities, ["storage"], "no declaration: storage only");
  assert.deepEqual(byKey.get("panel:all")?.capabilities, ["storage", "open-links", "suggest-messages"], "canonical order");
  assert.deepEqual(byKey.get("panel:none")?.capabilities, [], "an empty declaration grants nothing");
  for (const forbidden of ["network", "tools", "ipc", "node", "files", "credentials"]) {
    const entry = byKey.get(`panel:ask-${forbidden}`);
    assert.match(entry?.error ?? "", UNKNOWN, `${forbidden} cannot be declared`);
    assert.match(entry?.error ?? "", new RegExp(`panels/ask-${forbidden}\\.json is invalid`, "u"));
    assert.equal(entry?.capabilities, undefined, "an invalid surface has no capabilities");
    assert.equal(entry?.title, forbidden, "the title still comes from the page");
    await assert.rejects(
      service.readPluginSurface!({ ...target, pluginId: "board@local", kind: "panel", id: `ask-${forbidden}` }),
      UNKNOWN,
      `${forbidden}: the page is not opened`,
    );
  }
  assert.match(byKey.get("panel:twice")?.error ?? "", /declared once/u);
  assert.match(byKey.get("panel:extra")?.error ?? "", /panels\/extra\.json is invalid/u, "strict object");
  assert.match(byKey.get("panel:garbled")?.error ?? "", /it is not JSON/u);
  assert.match(byKey.get("panel:huge")?.error ?? "", /larger than 16 KiB/u);
  assert.match(byKey.get("panel:escape")?.error ?? "", /leaves the plugin folder/u, "a declaration cannot come from outside");
  assert.deepEqual(byKey.get("view:chart")?.capabilities, ["open-links"]);
  assert.match(byKey.get("view:fetcher")?.error ?? "", UNKNOWN);
  assert.deepEqual(byKey.get("viewer:table")?.capabilities, ["suggest-messages"]);

  // The Host hands the declaration out with the HTML, from the same files.
  assert.deepEqual(
    await service.readPluginSurface!({ ...target, pluginId: "board@local", kind: "panel", id: "all" }),
    { html: "<title>All</title>", capabilities: ["storage", "open-links", "suggest-messages"] },
  );
  assert.deepEqual(
    await service.readPluginSurface!({ ...target, pluginId: "board@local", kind: "panel", id: "plain" }),
    { html: "<title>Plain</title>", capabilities: ["storage"] },
  );
  assert.deepEqual(
    await service.readPluginSurface!({ ...target, pluginId: "board@local", kind: "view", id: "chart" }),
    { html: "<p>chart</p>", capabilities: ["open-links"] },
  );
  assert.deepEqual(
    await service.readPluginSurface!({ ...target, pluginId: "board@local", kind: "viewer", id: "table" }),
    { html: "<p>table</p>", capabilities: ["suggest-messages"] },
  );
  await assert.rejects(
    service.readPluginSurface!({ ...target, pluginId: "board@local", kind: "panel", id: "missing" }),
    /Unknown plugin surface/u,
  );
});

test("storage: the Host refuses every surface that did not declare it", async (t) => {
  const { base, plugins, service, target } = await host(t);
  const root = join(base, "plugins", "notes");
  const otherRoot = join(base, "plugins", "other");
  plugins.push(
    { id: "notes@local", name: "Notes", rootPath: root, enabled: true, packageStatus: "installed", mcpServerNames: [] },
    { id: "other@local", name: "Other", rootPath: otherRoot, enabled: true, packageStatus: "installed", mcpServerNames: [] },
    { id: "off@local", name: "Off", rootPath: otherRoot, enabled: false, packageStatus: "installed", mcpServerNames: [] },
  );
  await file(join(root, "panels", "keeper.html"), "<title>Keeper</title>");
  await file(join(root, "panels", "linker.html"), "<title>Linker</title>");
  await file(join(root, "panels", "linker.json"), JSON.stringify({ capabilities: ["open-links", "suggest-messages"] }));
  await file(join(root, "panels", "bare.html"), "<title>Bare</title>");
  await file(join(root, "panels", "bare.json"), JSON.stringify({ capabilities: [] }));
  await file(join(root, "panels", "bad.html"), "<title>Bad</title>");
  await file(join(root, "panels", "bad.json"), JSON.stringify({ capabilities: ["network"] }));
  await file(join(root, "viewers", "log.json"), JSON.stringify({ title: "Log", entry: "log.html", extensions: [".log"], capabilities: ["suggest-messages"] }));
  await file(join(root, "viewers", "log.html"), "<p>log</p>");
  await file(join(otherRoot, "panels", "secret.html"), "<title>Secret</title>");

  const storage = (pluginId: string, surface: unknown, request: unknown = { op: "set", key: "k", value: 1 }) =>
    service.pluginStorage!({ ...target, pluginId, surface, request } as never);
  assert.deepEqual(await storage("notes@local", { kind: "panel", id: "keeper" }), { ok: true }, "default declaration");
  for (const [surface, why] of [
    [{ kind: "panel", id: "linker" }, "declares other actions only"],
    [{ kind: "panel", id: "bare" }, "declares nothing"],
    [{ kind: "panel", id: "bad" }, "invalid declaration"],
    [{ kind: "viewer", id: "log" }, "a viewer without storage"],
    [{ kind: "panel", id: "secret" }, "another plugin's panel"],
    [{ kind: "panel", id: "../secret" }, "a path"],
    [{ kind: "panel", id: "missing" }, "unknown surface"],
    [{ kind: "tool", id: "keeper" }, "unknown kind"],
  ] as const) {
    await assert.rejects(storage("notes@local", surface), new RegExp(PLUGIN_SURFACE_STORAGE_UNDECLARED, "u"), why);
  }
  for (const surface of [undefined, null, "panel:keeper"]) {
    await assert.rejects(storage("notes@local", surface), /Unknown plugin surface/u, `malformed surface ${String(surface)}`);
  }
  await assert.rejects(storage("off@local", { kind: "panel", id: "secret" }), /This plugin is not enabled\./u);
  // Nothing refused was written: only the default panel's value exists.
  assert.deepEqual(await storage("notes@local", { kind: "panel", id: "keeper" }, { op: "list" }), { keys: ["k"] });
});

test("lifecycle: install a reviewed synthetic panel, open, reopen, change, remove and reinstall", async (t) => {
  const { base, plugins, storageRoot, create, target } = await host(t);
  const root = join(base, "plugins", "counter", "1.0.0");
  const counterHtml = "<!doctype html><title>Counter</title><p id=count>0</p>";
  await file(join(root, "panels", "counter.html"), counterHtml);
  await file(join(root, "panels", "counter.json"), JSON.stringify({ capabilities: ["storage", "suggest-messages"] }));
  const installed: FixturePlugin = {
    id: "counter@local",
    name: "Counter",
    rootPath: root,
    enabled: true,
    packageStatus: "installed",
    mcpServerNames: [],
  };
  const surface = { kind: "panel" as const, id: "counter" };
  const params = { ...target, pluginId: installed.id };

  // Before installation nothing is offered.
  let service = create();
  assert.deepEqual((await service.listPluginSurfaces!(target)).surfaces, []);
  await assert.rejects(service.readPluginSurface!({ ...params, kind: "panel", id: "counter" }), /not enabled/u);

  // Install: the panel is offered with its declaration; open it and keep a value.
  plugins.push(installed);
  const listed = (await service.listPluginSurfaces!(target)).surfaces;
  assert.deepEqual(listed, [
    { pluginId: "counter@local", pluginName: "Counter", kind: "panel", id: "counter", title: "Counter", capabilities: ["storage", "suggest-messages"] },
  ]);
  const opened = await service.readPluginSurface!({ ...params, kind: "panel", id: "counter" });
  assert.deepEqual(opened, { html: counterHtml, capabilities: ["storage", "suggest-messages"] });
  assert.deepEqual(await service.pluginStorage!({ ...params, surface, request: { op: "set", key: "count", value: 3 } }), { ok: true });

  // Reopen (a new load, here even through a restarted Host service): same page, same state.
  service = create();
  assert.deepEqual(await service.readPluginSurface!({ ...params, kind: "panel", id: "counter" }), opened);
  assert.deepEqual(await service.pluginStorage!({ ...params, surface, request: { op: "get", key: "count" } }), { found: true, value: 3 });

  // An update that drops `storage` takes effect at once on the Host.
  await file(join(root, "panels", "counter.json"), JSON.stringify({ capabilities: ["suggest-messages"] }));
  assert.deepEqual((await service.readPluginSurface!({ ...params, kind: "panel", id: "counter" })).capabilities, ["suggest-messages"]);
  await assert.rejects(
    service.pluginStorage!({ ...params, surface, request: { op: "get", key: "count" } }),
    new RegExp(PLUGIN_SURFACE_STORAGE_UNDECLARED, "u"),
  );
  await file(join(root, "panels", "counter.json"), JSON.stringify({ capabilities: ["storage", "suggest-messages"] }));

  // Turned off: nothing is offered, opened or stored.
  installed.enabled = false;
  assert.deepEqual((await service.listPluginSurfaces!(target)).surfaces, []);
  await assert.rejects(service.readPluginSurface!({ ...params, kind: "panel", id: "counter" }), /This plugin is not enabled\./u);
  await assert.rejects(
    service.pluginStorage!({ ...params, surface, request: { op: "get", key: "count" } }),
    /This plugin is not enabled\./u,
  );
  installed.enabled = true;

  // Removed: the same, and the plugin's storage file stays (only Delete All Data removes it).
  plugins.splice(plugins.indexOf(installed), 1);
  assert.deepEqual((await service.listPluginSurfaces!(target)).surfaces, []);
  await assert.rejects(service.readPluginSurface!({ ...params, kind: "panel", id: "counter" }), /This plugin is not enabled\./u);
  await assert.rejects(
    service.pluginStorage!({ ...params, surface, request: { op: "set", key: "count", value: 9 } }),
    /This plugin is not enabled\./u,
  );
  await access(pluginStoragePath(storageRoot, installed.id));

  // Reinstalled: the panel finds its data again, unchanged by the refused write.
  plugins.push(installed);
  assert.deepEqual(await service.pluginStorage!({ ...params, surface, request: { op: "get", key: "count" } }), { found: true, value: 3 });
});
