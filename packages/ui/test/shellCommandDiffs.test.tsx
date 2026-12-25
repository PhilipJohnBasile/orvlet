import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { shellFileObservationsSchema, bashOutputDisplaySchema } from "@orvlet/shared";
import { ShellCommandDiffs } from "../src/ToolCallBlocks/ShellCommandDiffs.js";
const observations = { toolCallId: "shell-call", attribution: "observed_interval", startedAt: "2026-09-30T12:00:00.000Z", completedAt: "2026-09-30T12:00:01.000Z", files: [
  { path: "/workspace/selected.ts", status: "changed", patch: "--- before\n+++ after\n-old\n+new", truncated: true },
  { path: "/workspace/refused.ts", status: "unavailable", reason: "The separate Read request was denied or failed." },
] };
test("rendered shell observations show bounded diff and unavailable state without claiming exclusive authorship", async () => {
  const container = testDom.window.document.getElementById("root")!, root = createRoot(container);
  const output = { display: bashOutputDisplaySchema.parse({ kind: "bash_output", output: "", truncated: false, fileObservations: observations }) };
  try {
    await act(async () => root.render(<ShellCommandDiffs output={output} />));
    assert.match(container.textContent!, /not proof of exclusive authorship/); assert.match(container.textContent!, /selected.ts: changed/);
    assert.match(container.textContent!, /Read request was denied/); assert.match(container.textContent!, /Diff truncated/);
    assert.equal(container.querySelectorAll("details").length, 2); assert.match(container.querySelector("pre")!.textContent!, /-old\n\+new/);
    await act(async () => root.render(<ShellCommandDiffs output={{ display: { ...output.display, fileObservations: { ...observations, attribution: "shell_proven" } } }} />));
    assert.equal(container.textContent, "");
  } finally { await act(async () => root.unmount()); }
});
test("observation wire bounds refuse oversized patches and more than eight files", () => {
  assert.equal(shellFileObservationsSchema.safeParse({ ...observations, files: [{ ...observations.files[0], patch: "x".repeat(8193) }] }).success, false);
  assert.equal(shellFileObservationsSchema.safeParse({ ...observations, files: Array.from({ length: 9 }, () => observations.files[0]) }).success, false);
});
test("discovered changed files without a diff open existing files through the code viewer", async () => {
  const container = testDom.window.document.getElementById("root")!, root = createRoot(container);
  const opened: unknown[] = [];
  const discovered = { status: "ok", root: "/repo/", files: [
    { path: "src/new.ts", change: "added" }, { path: "old.ts", change: "deleted" }, { path: "lib/a.ts", change: "replaced" },
  ], truncated: true };
  const output = { display: bashOutputDisplaySchema.parse({ kind: "bash_output", output: "", truncated: false, fileObservations: { ...observations, files: [], discovered } }) };
  try {
    await act(async () => root.render(<ShellCommandDiffs output={output} onOpenCodeViewer={(source) => opened.push(source)} />));
    const list = container.querySelector('[data-testid="shell-changed-files"]')!;
    assert.match(list.textContent!, /Files changed during this command \(Git status;/u);
    assert.match(list.textContent!, /More changed files are not listed/u);
    assert.equal(container.querySelectorAll("details").length, 0, "no diff section for entries without an automatic diff");
    const buttons = Array.from(list.querySelectorAll("button"));
    assert.deepEqual(buttons.map((b) => b.getAttribute("aria-label")), ["Open src/new.ts", "Open lib/a.ts"], "deleted files have no Open");
    await act(async () => buttons[0]!.click());
    assert.deepEqual(opened, [{ type: "file", title: "new.ts", path: "/repo/src/new.ts" }]);
    const unavailable = { display: bashOutputDisplaySchema.parse({ kind: "bash_output", output: "", truncated: false, fileObservations: { ...observations, files: [], discovered: { status: "unavailable", reason: "Status failed.", files: [] } } }) };
    await act(async () => root.render(<ShellCommandDiffs output={unavailable} />));
    assert.match(container.textContent!, /Changed files are not listed: Status failed/u);
  } finally { await act(async () => root.unmount()); }
});
test("discovery wire bounds refuse more than 200 names and unknown change kinds", () => {
  const one = { path: "a", change: "modified" };
  assert.equal(shellFileObservationsSchema.safeParse({ ...observations, discovered: { status: "ok", files: Array.from({ length: 201 }, () => one) } }).success, false);
  assert.equal(shellFileObservationsSchema.safeParse({ ...observations, discovered: { status: "ok", files: [{ path: "a", change: "renamed" }] } }).success, false);
});
test("an automatic diff on a discovered file is shown inline and Open shows it in the diff pane", async () => {
  const container = testDom.window.document.getElementById("root")!, root = createRoot(container);
  const opened: unknown[] = [];
  const patch = "--- a.ts\tbefore command\n+++ a.ts\tafter command\n@@ -1 +1 @@\n-old\n+new\n";
  const discovered = { status: "ok", root: "/repo", files: [
    { path: "src/a.ts", change: "modified", patch },
    { path: "big.txt", change: "modified", diffUnavailable: "The file is larger than 32 KiB." },
    { path: "gone.ts", change: "deleted", patch: "--- gone.ts\n+++ gone.ts\n-x\n", truncated: true },
  ] };
  const output = { display: bashOutputDisplaySchema.parse({ kind: "bash_output", output: "", truncated: false, fileObservations: { ...observations, files: [], discovered } }) };
  try {
    await act(async () => root.render(<ShellCommandDiffs output={output} onOpenCodeViewer={(source) => opened.push(source)} />));
    const list = container.querySelector('[data-testid="shell-changed-files"]')!;
    const diffs = list.querySelectorAll('[data-testid="shell-changed-file-diff"]');
    assert.equal(diffs.length, 2);
    assert.match(diffs[0]!.querySelector("pre")!.textContent!, /-old\n\+new/u);
    assert.match(diffs[1]!.textContent!, /truncated; not the full change/u);
    assert.match(list.textContent!, /No diff: The file is larger than 32 KiB\./u);
    const buttons = Array.from(list.querySelectorAll("button"));
    assert.deepEqual(buttons.map((b) => b.getAttribute("aria-label")), ["Open diff for src/a.ts", "Open big.txt", "Open diff for gone.ts"], "a deleted file with a diff can show it");
    await act(async () => buttons[0]!.click());
    assert.deepEqual(opened, [{ type: "patch", title: "Shell command changes: a.ts", path: "/repo/src/a.ts", patch }]);
    assert.equal(shellFileObservationsSchema.safeParse({ ...observations, discovered: { ...discovered, files: [{ path: "a", change: "modified", patch: "x".repeat(8193) }] } }).success, false);
  } finally { await act(async () => root.unmount()); }
});
