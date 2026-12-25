// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/pluginSurfaces.test.ts
// Plugin surfaces (specs/plugin-surfaces.md): tool patterns (only the plugin's own tools), redacted
// view data, no surfaces for remote tasks, the storage-only bridge, panel commands and tab identity.
import assert from "node:assert/strict";
import test from "node:test";
import {
  isOwnPluginToolPattern,
  matchesPluginToolPattern,
  pluginOwnToolPrefixes,
  pluginPanelTitle,
  pluginSurfaceResourceUri,
  pluginViewFileSchema,
  pluginViewsForTool,
  redactPluginViewData,
  type PluginStorageRequest,
  type PluginSurfaceEntry,
} from "@orvlet/shared/plugin-surfaces";
import { handlePluginSurfaceToolCall, PLUGIN_SURFACE_TOOL_REFUSED } from "../src/plugin-surfaces/pluginSurfaceBridge.js";
import { pluginPanelCommandArgument, pluginPanels } from "../src/plugin-surfaces/usePluginPanelCommands.js";
import { createArtifactSidePaneTab } from "../src/artifacts/openArtifactSidePane.js";
import { pluginSurfaceWorkspace } from "../src/plugin-surfaces/usePluginSurfaces.js";

test("tool patterns: exact names and trailing-* prefixes; never everything", () => {
  assert.equal(matchesPluginToolPattern("ext__charts__plot", "ext__charts__plot"), true);
  assert.equal(matchesPluginToolPattern("ext__charts__*", "ext__charts__bar"), true);
  assert.equal(matchesPluginToolPattern("ext__charts__*", "ext__maps__x"), false);
  assert.equal(matchesPluginToolPattern("*", "Bash"), false);
  assert.equal(pluginViewFileSchema.safeParse({ title: "x", entry: "a.html", tools: ["*"] }).success, false);
  assert.equal(pluginViewFileSchema.safeParse({ title: "x", entry: "../a.html", tools: ["a"] }).success, false);
  assert.equal(pluginViewFileSchema.safeParse({ title: "x", entry: "a.html", tools: ["mcp__w__*"] }).success, true);
  const surfaces: PluginSurfaceEntry[] = [
    { pluginId: "p", pluginName: "P", kind: "view", id: "v", title: "V", tools: ["mcp__w__*"] },
    { pluginId: "p", pluginName: "P", kind: "view", id: "bad", title: "B", tools: ["mcp__w__*"], error: "broken" },
    { pluginId: "p", pluginName: "P", kind: "panel", id: "board", title: "Board" },
  ];
  assert.deepEqual(pluginViewsForTool(surfaces, "mcp__w__forecast").map((surface) => surface.id), ["v"]);
  assert.deepEqual(pluginPanels(surfaces).map(pluginPanelCommandArgument), ["p:board"]);
  assert.equal(pluginPanelTitle("<title>  A   B </title>", "id"), "A B");
  assert.equal(pluginPanelTitle("<p>no title</p>", "id"), "id");
  assert.match(pluginSurfaceResourceUri("counter@local", "panel", "board"), /^ui:\/\/orvlet-plugin\/counter%40local\/panel\/board$/);
});

test("the bridge answers only the four storage calls, for the surface's own plugin", async () => {
  const seen: PluginStorageRequest[] = [];
  const storage = async (request: PluginStorageRequest) => {
    seen.push(request);
    return request.op === "get" ? { found: true, value: 1 } : { ok: true as const };
  };
  const got = await handlePluginSurfaceToolCall("orvlet_storage_get", { key: "count" }, storage);
  assert.deepEqual(got.structuredContent, { found: true, value: 1 });
  await handlePluginSurfaceToolCall("orvlet_storage_set", { key: "count", value: 2 }, storage);
  assert.deepEqual(seen, [
    { op: "get", key: "count" },
    { op: "set", key: "count", value: 2 },
  ]);
  const refused = await handlePluginSurfaceToolCall("mcp__fs__write_file", { path: "/etc/x" }, storage);
  assert.equal(refused.isError, true);
  assert.match(JSON.stringify(refused.content), new RegExp(PLUGIN_SURFACE_TOOL_REFUSED));
  const pluginSmuggled = await handlePluginSurfaceToolCall("orvlet_storage_get", { key: "k", pluginId: "other" }, storage);
  assert.equal(pluginSmuggled.isError, true, "the page cannot name a plugin");
  const failing = await handlePluginSurfaceToolCall("orvlet_storage_get", { key: "k" }, async () => {
    throw new Error("This plugin is not enabled.");
  });
  assert.match(JSON.stringify(failing.content), /not enabled/);
  assert.equal(seen.length, 2);
});

test("one tab per plugin surface (and per tool call for views)", () => {
  const panel = createArtifactSidePaneTab({
    taskId: "t",
    workspacePath: "/w",
    target: { kind: "plugin-surface", pluginId: "p", pluginName: "P", surfaceKind: "panel", surfaceId: "board", title: "Board" },
  });
  const again = createArtifactSidePaneTab({
    taskId: "t",
    workspacePath: "/w",
    target: { kind: "plugin-surface", pluginId: "p", pluginName: "P", surfaceKind: "panel", surfaceId: "board", title: "Board" },
  });
  assert.equal(panel.id, again.id);
  const view = createArtifactSidePaneTab({
    taskId: "t",
    workspacePath: "/w",
    target: { kind: "plugin-surface", pluginId: "p", pluginName: "P", surfaceKind: "view", surfaceId: "v", title: "V", toolCallId: "c1" },
  });
  assert.notEqual(view.id, panel.id);
});

test("a view may only show its own plugin's tools", () => {
  const own = pluginOwnToolPrefixes({ mcpServerNames: ["weather.api"], extensionNames: ["Charts"] });
  assert.deepEqual(own, ["mcp__weather_api__", "ext__charts__"]);
  assert.equal(isOwnPluginToolPattern("mcp__weather_api__forecast", own), true);
  assert.equal(isOwnPluginToolPattern("mcp__weather_api__*", own), true);
  assert.equal(isOwnPluginToolPattern("ext__charts__*", own), true);
  for (const foreign of ["Bash", "B*", "mcp__*", "mcp__weather*", "mcp__weather_api__", "mcp__mail__read", "ext__maps__*", "*"]) {
    assert.equal(isOwnPluginToolPattern(foreign, own), false, foreign);
  }
});

test("a view gets the call's data with secrets removed", () => {
  const data = redactPluginViewData(
    { url: "https://user:hunter2@example.com/x", nested: { header: "Authorization: Bearer abcdefghijklmnop1234567890" }, count: 3 },
    "token ghp_abcdefghijklmnopqrstuvwxyz0123456789 found",
  );
  const text = JSON.stringify(data);
  assert.doesNotMatch(text, /hunter2|abcdefghijklmnop1234567890|ghp_abcdefghijklmnopqrstuvwxyz0123456789/);
  assert.equal(data.input.count, 3);
  assert.match(data.resultText ?? "", /found/);
});

test("a remote task offers no plugin surfaces; the local Host's plugins are never used for it", () => {
  const base = { available: true, workspacePath: "/work", open: () => {} };
  assert.deepEqual(pluginSurfaceWorkspace(base), { workspacePath: "/work" });
  assert.equal(pluginSurfaceWorkspace({ ...base, remote: true }), null);
  assert.equal(pluginSurfaceWorkspace({ ...base, available: false }), null);
  assert.equal(pluginSurfaceWorkspace(null), null);
});

test("file viewers: matched by extension, given the base name and redacted text, never a path", async () => {
  const { pluginViewersForFile, pluginViewerData, fileExtensionOf } = await import("@orvlet/shared/plugin-surfaces");
  const { readFileForPluginViewer } = await import("../src/plugin-surfaces/OpenWithPluginViewerAction.js");
  const viewer = (id: string, extensions: string[], error?: string): PluginSurfaceEntry => ({
    pluginId: "grid@local",
    pluginName: "Grid",
    kind: "viewer",
    id,
    title: id,
    extensions,
    ...(error ? { error } : {}),
  });
  const surfaces = [viewer("table", [".csv", ".tsv"]), viewer("broken", [".csv"], "invalid"), viewer("logs", [".log"])];
  assert.deepEqual(pluginViewersForFile(surfaces, "/work/data/Report.CSV").map((entry) => entry.id), ["table"]);
  assert.deepEqual(pluginViewersForFile(surfaces, "/work/README"), []);
  assert.deepEqual(pluginViewersForFile(surfaces, "/work/.csv"), [], "a dot file has no extension");
  assert.equal(fileExtensionOf("a/b.tar.GZ"), ".gz");

  const data = pluginViewerData("/Users/me/project/data/keys.csv", "name,token\nci,ghp_abcdefghijklmnopqrstuvwxyz0123456789AB\n");
  assert.deepEqual(data.input, { fileName: "keys.csv", extension: ".csv" });
  assert.doesNotMatch(JSON.stringify(data), /\/Users\/me/u, "no path reaches the viewer");
  assert.doesNotMatch(data.resultText, /ghp_abcdefghijklmnopqrstuvwxyz0123456789AB/u, "secrets are removed");
  assert.throws(() => pluginViewerData("big.csv", "x".repeat(1024 * 1024 + 1)), /larger than 1 MiB/u);

  const bytes = new TextEncoder().encode("a,b\n1,2\n");
  const reader = (content: Uint8Array, size = content.length) => ({
    stat: async () => ({ type: "file" as const, size }),
    readFileRange: async ({ offset, length }: { path: string; offset: number; length: number }) => content.slice(offset, offset + length),
  });
  assert.deepEqual(await readFileForPluginViewer(reader(bytes), "/work/a.csv"), { text: "a,b\n1,2\n" });
  assert.match(String((await readFileForPluginViewer(reader(Uint8Array.from([0x61, 0, 0x62])), "/work/a.csv") as { error: string }).error), /not a text file/u);
  assert.match(String((await readFileForPluginViewer(reader(Uint8Array.from([0xff, 0xfe, 0x41])), "/work/a.csv") as { error: string }).error), /not a text file/u);
  assert.match(String((await readFileForPluginViewer(reader(bytes, 2 * 1024 * 1024), "/work/a.csv") as { error: string }).error), /larger than 1 MiB/u);

  // One tab per viewer and file.
  const tab = createArtifactSidePaneTab({
    taskId: "task-1",
    workspacePath: "/work",
    target: { kind: "plugin-surface", pluginId: "grid@local", pluginName: "Grid", surfaceKind: "viewer", surfaceId: "table", title: "a.csv · table", toolCallId: "file:/work/a.csv", toolInput: data.input, toolResultText: "x" },
  });
  assert.match(tab.id, /viewer:table:file%3A%2Fwork%2Fa\.csv/u);
});
