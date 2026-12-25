import "./domGlobals.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import { useDocumentComparisonActions } from "../src/document-comparison/useDocumentComparisonActions.js";
import { testDom } from "./domGlobals.js";

type Params = Parameters<typeof useDocumentComparisonActions>[0];
async function setup() {
  const selections: Array<(path: string | null) => void> = [];
  const opened: unknown[] = [];
  let saved = 0;
  const platform = { selectFile: () => new Promise<string | null>(resolve => { selections.push(resolve); }) } as unknown as IPlatformService;
  const artifactOpener = { available: true, open: (...args: unknown[]) => { opened.push(args); } };
  const service = { saveTable: async () => { saved += 1; return { path: "/should-not-be-created.md", title: "Unexpected" }; } } as unknown as NonNullable<Params["service"]>;
  const params: Params = { columns: [], rows: [], platform, service, target: { workspacePath: "/owned/project" }, taskId: "task-a", artifactOpener };
  let actions!: ReturnType<typeof useDocumentComparisonActions>;
  const root = createRoot(testDom.window.document.getElementById("root")!);
  let mounted = true;
  function Probe({ value }: { value: Params }) { actions = useDocumentComparisonActions(value); return null; }
  async function render(value: Params) { await act(async () => { root.render(<Probe value={value} />); }); }
  await render(params);
  return { params, selections, opened, saved: () => saved, render,
    async begin() { let pending!: Promise<void>; await act(async () => { pending = actions.openSavedArtifact(); }); return { pending }; },
    async finish(index: number, path: string | null, pending: Promise<void>) { await act(async () => { selections[index]!(path); await pending; }); },
    async unmount() { if (mounted) { await act(async () => { root.unmount(); }); mounted = false; } },
  };
}

test("native chooser cancellation leaves the pane unchanged; a selected existing path is opened exactly without generating a table", async () => {
  const h = await setup();
  try {
    let run = await h.begin(); await h.finish(0, null, run.pending); assert.equal(h.opened.length, 0);
    run = await h.begin(); await h.finish(1, "/owned/private/Comparison.MD", run.pending);
    assert.deepEqual(h.opened, [[{ kind: "file", path: "/owned/private/Comparison.MD", title: "Document comparison" }, { taskId: "task-a" }]]);
    assert.equal(h.saved(), 0);
  } finally { await h.unmount(); }
});

for (const [name, change] of [
  ["task", (p: Params): Params => ({ ...p, taskId: "task-b" })],
  ["workspace path", (p: Params): Params => ({ ...p, target: { workspacePath: "/other/project" } })],
  ["equal-path remote identity", (p: Params): Params => ({ ...p, target: { ...p.target, workspaceIdentity: "remote:A" } })],
  ["exact lease", (p: Params): Params => ({ ...p, target: { ...p.target, remoteSessionId: " A " } })],
  ["platform", (p: Params): Params => ({ ...p, platform: { ...p.platform! } as IPlatformService })],
  ["artifact opener", (p: Params): Params => ({ ...p, artifactOpener: { ...p.artifactOpener! } })],
] as const) test(`pending native chooser refuses changed ${name}`, async () => {
  const h = await setup();
  try { const run = await h.begin(); await h.render(change(h.params)); await h.finish(0, "/owned/private/stale.md", run.pending); assert.equal(h.opened.length, 0); assert.equal(h.saved(), 0); }
  finally { await h.unmount(); }
});

for (const identity of ["remote:A", "remote:ssh:owned:22:user:/owned/project", " remote:A "]) test(`disconnected ${identity} never invokes the local native chooser`, async () => {
  const h = await setup();
  try { await h.render({ ...h.params, target: { ...h.params.target, workspaceIdentity: identity } }); const run = await h.begin(); await run.pending; assert.equal(h.selections.length, 0); assert.equal(h.opened.length, 0); }
  finally { await h.unmount(); }
});

test("unmount invalidates the pending result and retained callback", async () => {
  const h = await setup();
  try { const run = await h.begin(); await h.unmount(); await h.finish(0, "/owned/private/stale.md", run.pending); assert.equal(h.opened.length, 0); const after = await h.begin(); await after.pending; assert.equal(h.selections.length, 1); }
  finally { await h.unmount(); }
});

test("owner change-and-return cannot revive an old chooser result", async () => {
  const h = await setup();
  try { const run = await h.begin(); await h.render({ ...h.params, taskId: "task-b" }); await h.render(h.params); await h.finish(0, "/owned/private/stale.md", run.pending); assert.equal(h.opened.length, 0); }
  finally { await h.unmount(); }
});

test("only the newest admitted chooser can open the pane", async () => {
  const h = await setup();
  try { const old = await h.begin(), current = await h.begin(); await h.finish(1, "/owned/private/current.md", current.pending); await h.finish(0, "/owned/private/stale.md", old.pending); assert.equal(h.opened.length, 1); assert.deepEqual(h.opened[0], [{ kind: "file", path: "/owned/private/current.md", title: "Document comparison" }, { taskId: "task-a" }]); }
  finally { await h.unmount(); }
});

test("mutating the existing target cannot rewrite captured owner admission", async () => {
  const h = await setup();
  try { const run = await h.begin(); h.params.target.workspacePath = "/other/project"; await h.finish(0, "/owned/private/stale.md", run.pending); assert.equal(h.opened.length, 0); }
  finally { await h.unmount(); }
});

test("replacing a callback on the same opener cannot inherit captured admission", async () => {
  const h = await setup(); let replacementCalls = 0;
  try { const run = await h.begin(); h.params.artifactOpener!.open = () => { replacementCalls += 1; }; await h.finish(0, "/owned/private/stale.md", run.pending); assert.equal(h.opened.length, 0); assert.equal(replacementCalls, 0); }
  finally { await h.unmount(); }
});
