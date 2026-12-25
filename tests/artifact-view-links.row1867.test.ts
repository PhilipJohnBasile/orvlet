// Run with: pnpm exec tsx --test tests/artifact-view-links.row1867.test.ts
// Row 1867 (specs/artifacts.md, "Views and links"): a multi-view artifact lists its views, each view
// has a copyable `orvlet://shortcuts/open-artifact?...#anchor` link, and that link opens the task,
// then the artifact on that view, routed by the exact workspace key.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildArtifactViewLink,
  extractArtifactViews,
  withArtifactViewAnchor,
} from "../packages/shared/src/artifactViews.ts";
import { buildShortcutUrl, parseShortcutUrl } from "../packages/shared/src/shortcuts-spotlight.ts";
import { mcpBridgeParamsSchemas, mcpBridgeWindowTaskOpenParamsSchema } from "../packages/shared/src/index.ts";
import { ShortcutActionController, type ShortcutActionDeps } from "../packages/desktop/src/main/shortcuts/shortcutActions.ts";
import {
  artifactViewRequestMatches,
  readArtifactViewRequest,
} from "../packages/ui/src/artifacts/artifactViewRequests.ts";

const tabbed = `<!doctype html><html><body>
<nav><a href="#overview">Overview</a> <a href="#costs">Costs &amp; risks</a> <a href="#nowhere">Missing</a> <a href="https://example.com/#x">External</a></nav>
<div id="overview" role="tabpanel"><h2>Overview heading</h2></div>
<div id="costs" role="tabpanel" aria-label="Costs and risks"></div>
<div id="1bad" role="tabpanel"></div>
</body></html>`;

test("tab panels are the views, labelled by aria-label or their first heading; bad ids are dropped", () => {
  assert.deepEqual(extractArtifactViews(tabbed), [
    { anchor: "overview", label: "Overview heading" },
    { anchor: "costs", label: "Costs and risks" },
  ]);
});

test("sections with ids are views, and data-orvlet-view names them", () => {
  const html = '<section id="intro"><h1>Intro</h1></section><section id="data" data-orvlet-view="The data"></section><div id="x"></div>';
  assert.deepEqual(extractArtifactViews(html), [
    { anchor: "intro", label: "Intro" },
    { anchor: "data", label: "The data" },
  ]);
});

test("a page that marks no views uses the targets of its own in-page links", () => {
  const html = '<a href="#one">First</a><a href="#two">Second</a><a href="#ghost">Ghost</a><h2 id="one">x</h2><p id="two">y</p>';
  assert.deepEqual(extractArtifactViews(html), [
    { anchor: "one", label: "First" },
    { anchor: "two", label: "Second" },
  ]);
  assert.deepEqual(extractArtifactViews("<p>no views</p>"), []);
});

test("view links round-trip through the shortcut parser with the exact workspace key", () => {
  const target = { taskId: "task_1", workspace: "remote:ssh:host:/repo with space", artifactId: "abc123DEF", anchor: "costs" };
  const link = buildArtifactViewLink(target);
  assert.match(link, /^orvlet:\/\/shortcuts\/open-artifact\?task=task_1&workspace=remote%3Assh%3Ahost%3A%2Frepo\+with\+space&artifact=abc123DEF#costs$/);
  assert.deepEqual(parseShortcutUrl(link), { ok: true, action: { kind: "open-artifact", ...target } });
  assert.equal(buildShortcutUrl({ kind: "open-artifact", ...target }), link);
  const withoutAnchor = parseShortcutUrl(buildArtifactViewLink({ ...target, anchor: undefined }));
  assert.deepEqual(withoutAnchor, { ok: true, action: { kind: "open-artifact", taskId: "task_1", workspace: target.workspace, artifactId: "abc123DEF" } });
});

test("forged or incomplete artifact links are refused", () => {
  const base = "orvlet://shortcuts/open-artifact";
  for (const bad of [
    `${base}?task=t&artifact=a`,
    `${base}?task=t&workspace=/r`,
    `${base}?task=t&workspace=/r&artifact=a&path=/etc/passwd`,
    `${base}?task=t&workspace=/r&artifact=a/../b`,
    `${base}?task=t&task=u&workspace=/r&artifact=a`,
    `${base}?task=t&workspace=/r&artifact=a#1bad`,
    `${base}?task=t&workspace=/r&artifact=a#a%20b`,
    `${base}?task=bad%20id&workspace=/r&artifact=a`,
    `orvlet://user:pw@shortcuts/open-artifact?task=t&workspace=/r&artifact=a`,
  ]) {
    assert.equal(parseShortcutUrl(bad).ok, false, bad);
  }
  assert.throws(() => buildArtifactViewLink({ taskId: "t", workspace: "/r", artifactId: "a", anchor: "bad anchor" }));
});

test("the anchor is appended to the mounted artifact address and replaces an earlier one", () => {
  assert.equal(withArtifactViewAnchor("orvlet-artifact://h/abc/index.html", "costs"), "orvlet-artifact://h/abc/index.html#costs");
  assert.equal(withArtifactViewAnchor("orvlet-artifact://h/abc/index.html#a", "b"), "orvlet-artifact://h/abc/index.html#b");
  assert.equal(withArtifactViewAnchor("orvlet-artifact://h/abc/index.html", "bad anchor"), "orvlet-artifact://h/abc/index.html");
  assert.equal(withArtifactViewAnchor("orvlet-artifact://h/abc/index.html", null), "orvlet-artifact://h/abc/index.html");
});

test("the window task-open request carries the artifact only in the internal schema", () => {
  const request = { taskId: "t", workspace: "/repo", artifact: { artifactId: "a1", anchor: "costs" } };
  assert.equal(mcpBridgeWindowTaskOpenParamsSchema.safeParse(request).success, true);
  assert.equal(mcpBridgeWindowTaskOpenParamsSchema.safeParse({ ...request, artifact: { artifactId: "a1", anchor: "bad anchor" } }).success, false);
  assert.equal(mcpBridgeWindowTaskOpenParamsSchema.safeParse({ ...request, artifact: { artifactId: "a1", path: "/x" } }).success, false);
  assert.equal(mcpBridgeParamsSchemas["tasks.open"].safeParse(request).success, false);
});

test("Main opens the exact workspace's window with the artifact and view attached", async () => {
  const calls: Array<{ id: number; method: string; params: unknown }> = [];
  const focused: number[] = [];
  const deps: ShortcutActionDeps = {
    windows: () => [1, 2],
    ensureWindow() {},
    ask: async (id, method, params) => {
      calls.push({ id, method, params });
      if (method === "workspaces.list") {
        return { ok: true, result: { workspaces: [{ workspace: id === 2 ? "remote:ssh:b:/repo" : "remote:ssh:a:/repo", name: "R", remote: true, noProject: false }] } };
      }
      return { ok: true, result: { opened: true } };
    },
    focusWindow: (id) => focused.push(id),
    confirmStart: async () => false,
    openTask() {},
    openSearch() {},
    notify() {},
    logger: { info() {}, warn() {} },
    windowWaitMs: 100,
    sleep: async () => undefined,
  };
  const outcome = await new ShortcutActionController(deps).handle({
    kind: "open-artifact",
    taskId: "same",
    workspace: "remote:ssh:b:/repo",
    artifactId: "art1",
    anchor: "costs",
  });
  assert.deepEqual(outcome, { status: "opened-task", taskId: "same" });
  const opens = calls.filter((call) => call.method === "tasks.open");
  assert.deepEqual(opens.map((call) => call.id), [2]);
  assert.deepEqual(opens[0]!.params, { taskId: "same", workspace: "remote:ssh:b:/repo", artifact: { artifactId: "art1", anchor: "costs" } });
  assert.deepEqual(focused, [2]);
});

test("the window opens the artifact only when its open task and workspace key match the request", () => {
  const request = readArtifactViewRequest(new CustomEvent("x", { detail: { taskId: "t", workspace: "remote:ssh:b:/repo", artifactId: "a", anchor: "costs" } }));
  assert.ok(request);
  assert.equal(artifactViewRequestMatches(request!, { taskId: "t", workspacePath: "/repo", workspaceIdentity: "remote:ssh:b:/repo" }), true);
  assert.equal(artifactViewRequestMatches(request!, { taskId: "t", workspacePath: "/repo" }), false, "a path alone is not the remote identity");
  assert.equal(artifactViewRequestMatches(request!, { taskId: "other", workspacePath: "/repo", workspaceIdentity: "remote:ssh:b:/repo" }), false);
  assert.equal(readArtifactViewRequest(new CustomEvent("x", { detail: { taskId: 1 } })), null);
});

test("the artifact pane shows the views menu, the anchor and the source toggle", () => {
  const view = readFileSync(new URL("../packages/ui/src/artifacts/FileArtifactView.tsx", import.meta.url), "utf8");
  assert.match(view, /extractArtifactViews\(state\.entryText\)/);
  assert.match(view, /src=\{shownUrl \?\? state\.mountUrl\}/);
  assert.match(view, /<ArtifactSourceToggle/);
  assert.match(view, /<ArtifactHtmlSource code=\{state\.entryText\}/);
  const app = readFileSync(new URL("../packages/ui/src/App.tsx", import.meta.url), "utf8");
  assert.match(app, /<ArtifactViewRequestHost \/>/);
});
