// specs/editor-edit-flow.md: cross-file edit tracking (base kept across saves, reverted files dropped,
// limits, workspaces kept apart, revisions), stale answers dropped, the automatic-synthesis rule, and
// the rendered panel asking the Local Host service for next steps. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/editFlowStore.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IEditorCompletionService } from "@orvlet/services";
import type { EditFlowRequest } from "@orvlet/shared";
import {
  boundTrackedWorkspaces,
  recordCheckedEdit,
  recordTrackedEdit,
  shouldAutoSynthesize,
  useEditFlowStore,
  type WorkspaceEdits,
} from "../src/file-editor/editFlowStore.js";
import { openWorkspaceKeys } from "../src/file-editor/useEditorWorkspaceCleanup.js";
import { EditFlowPanel } from "../src/file-editor/EditFlowPanel.js";
import { useFileEditorSettings } from "../src/lib/fileEditorSettings.js";

const EMPTY: WorkspaceEdits = { files: [], revision: 0, synthesis: null, autoRevision: 0 };
const save = (entry: WorkspaceEdits, path: string, previous: string, saved: string) =>
  recordTrackedEdit(entry, { path: `/p/${path}`, relativePath: path, previous, saved, now: 1 });

test("tracking keeps each file's first base across saves and drops a file saved back to it", () => {
  let entry = save(EMPTY, "a.ts", "one", "two");
  entry = save(entry, "a.ts", "two", "three");
  assert.deepEqual(entry.files.map((file) => [file.relativePath, file.base, file.latest]), [["a.ts", "one", "three"]]);
  assert.equal(entry.revision, 2);
  entry = save(entry, "b.ts", "x", "y");
  entry = save(entry, "a.ts", "three", "one");
  assert.deepEqual(entry.files.map((file) => file.relativePath), ["b.ts"], "a.ts is back to its base");
  assert.equal(save(entry, "c.ts", "same", "same"), entry, "an unchanged save of an untracked file changes nothing");
});

test("at most 10 files (oldest dropped) and files up to 256 KiB are tracked", () => {
  let entry = EMPTY;
  for (let index = 0; index < 12; index += 1) entry = save(entry, `f${index}.ts`, "a", "b");
  assert.equal(entry.files.length, 10);
  assert.equal(entry.files[0]!.relativePath, "f2.ts");
  const big = "x".repeat(256 * 1024 + 1);
  assert.equal(save(entry, "big.ts", "a", big), entry);
});

test("the store keeps workspaces apart, drops stale answers and starts one synthesis per revision", () => {
  const store = useEditFlowStore.getState();
  store.record("/w1", { path: "/w1/a.ts", relativePath: "a.ts", previous: "a", saved: "b" });
  store.record("/w2", { path: "/w2/a.ts", relativePath: "a.ts", previous: "a", saved: "c" });
  assert.equal(useEditFlowStore.getState().workspaces["/w1"]!.files[0]!.latest, "b");
  assert.equal(useEditFlowStore.getState().workspaces["/w2"]!.files[0]!.latest, "c");
  const revision = useEditFlowStore.getState().begin("/w1", "r1", true);
  assert.equal(revision, 1);
  assert.equal(useEditFlowStore.getState().begin("/w1", "r2", false), null, "one running synthesis per revision");
  useEditFlowStore.getState().record("/w1", { path: "/w1/b.ts", relativePath: "b.ts", previous: "a", saved: "b" });
  assert.equal(useEditFlowStore.getState().finish("/w1", { revision: 1, requestId: "r1", status: "ready", intent: "i", steps: [{ title: "s" }] }), false, "stale answer dropped");
  const next = useEditFlowStore.getState().begin("/w1", "r3", false)!;
  assert.equal(useEditFlowStore.getState().finish("/w1", { revision: next, requestId: "r3", status: "ready", intent: "i", steps: [{ title: "s" }] }), true);
  assert.equal(useEditFlowStore.getState().begin("/w1", "r4", false), null, "a ready answer for this revision is kept");
  useEditFlowStore.getState().clear("/w1");
  useEditFlowStore.getState().clear("/w2");
  assert.deepEqual(useEditFlowStore.getState().workspaces, {});
});

test("automatic synthesis needs AI completions, an allowed model, two files and a new revision", () => {
  const two = save(save(EMPTY, "a.ts", "a", "b"), "b.ts", "a", "b");
  assert.equal(shouldAutoSynthesize({ aiCompletions: true, allowed: true, entry: two }), true);
  assert.equal(shouldAutoSynthesize({ aiCompletions: false, allowed: true, entry: two }), false);
  assert.equal(shouldAutoSynthesize({ aiCompletions: true, allowed: false, entry: two }), false);
  assert.equal(shouldAutoSynthesize({ aiCompletions: true, allowed: true, entry: save(EMPTY, "a.ts", "a", "b") }), false);
  assert.equal(shouldAutoSynthesize({ aiCompletions: true, allowed: true, entry: { ...two, autoRevision: two.revision } }), false);
});

test("the panel lists the edited files, asks the Local Host for next steps with the diffs and shows them", async () => {
  const requests: EditFlowRequest[] = [];
  const service = {
    describe: async () => ({ available: true, providerId: "local", providerName: "Local", modelId: "m", local: true, path: "chat" as const }),
    complete: async () => ({ status: "empty" as const, latencyMs: 0 }),
    suggestEdit: async () => ({ status: "empty" as const, latencyMs: 0 }),
    synthesizeEditFlow: async (request: EditFlowRequest) => {
      requests.push(request);
      return {
        status: "ok" as const,
        intent: "Renaming fetchUser to loadUser",
        steps: [{ title: "Update the settings page", path: "src/settings.ts" }],
        providerId: "local",
        modelId: "m",
        latencyMs: 3,
      };
    },
    checkEditFlowPaths: async () => ({ accepted: [], refused: [] }),
    cancel: async () => undefined,
  } satisfies IEditorCompletionService;
  useFileEditorSettings.getState().update({ aiCompletions: false });
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const opened: Array<[string, number]> = [];
  try {
    await act(async () => {
      root.render(
        <EditFlowPanel workspaceKey="/p" workspaceRoot="/p" service={service} sendToTask={null} onOpenFile={(path, line) => opened.push([path, line])} />,
      );
    });
    assert.equal(container.querySelector("[data-testid=file-editor-edit-flow]"), null, "nothing before two files");
    await act(async () => {
      useEditFlowStore.getState().record("/p", { path: "/p/src/api.ts", relativePath: "src/api.ts", previous: "export function fetchUser() {}\n", saved: "export function loadUser() {}\n" });
      useEditFlowStore.getState().record("/p", { path: "/p/src/profile.ts", relativePath: "src/profile.ts", previous: "fetchUser();\n", saved: "loadUser();\n" });
    });
    const panel = container.querySelector("[data-testid=file-editor-edit-flow]");
    assert.ok(panel?.textContent?.includes("You changed 2 files: api.ts, profile.ts"));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    assert.equal(requests.length, 0, "no automatic request while AI completions is off");
    const suggest = container.querySelector<HTMLButtonElement>("[data-testid=file-editor-edit-flow-suggest]")!;
    await act(async () => {
      suggest.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0]!.files.map((file) => file.path), ["src/api.ts", "src/profile.ts"]);
    assert.ok(requests[0]!.files[0]!.diff.includes("-export function fetchUser() {}\n+export function loadUser() {}"));
    assert.equal(requests[0]!.remoteConsentProviderId, undefined, "a local model needs no consent");
    const steps = container.querySelector("[data-testid=file-editor-edit-flow-steps]");
    assert.ok(steps?.textContent?.includes("Renaming fetchUser to loadUser"));
    assert.ok(steps?.textContent?.includes("Update the settings page"));
    const continueButton = container.querySelector<HTMLButtonElement>("[data-testid=file-editor-edit-flow-continue]")!;
    assert.equal(continueButton.disabled, true, "no task in the side pane");
    assert.ok(steps?.textContent?.includes("Open a task of this project in the side pane first."));
    const fileLink = [...steps!.querySelectorAll("button")].find((button) => button.textContent === "settings.ts")!;
    await act(async () => fileLink.click());
    assert.deepEqual(opened, [["/p/src/settings.ts", 1]]);

    // With AI completions on, a new save starts the synthesis by itself after the pause.
    await act(async () => {
      useFileEditorSettings.getState().update({ aiCompletions: true });
      useEditFlowStore.getState().record("/p", { path: "/p/src/settings.ts", relativePath: "src/settings.ts", previous: "fetchUser;\n", saved: "loadUser;\n" });
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 2_300)));
    assert.equal(requests.length, 2, "automatic synthesis after the pause");
    assert.equal(requests[1]!.files.length, 3);
  } finally {
    await act(async () => root.unmount());
    useEditFlowStore.getState().clear("/p");
    useFileEditorSettings.getState().update({ aiCompletions: false });
  }
});

test("a save is recorded only after the Local Host accepted the file, under its real relative path", async () => {
  const asked: string[][] = [];
  const service = {
    checkEditFlowPaths: async (request: { paths: string[] }) => {
      asked.push(request.paths);
      const path = request.paths[0]!;
      return path.endsWith("link.ts")
        ? { accepted: [], refused: [{ path, reason: "The file is outside the project." }] }
        : { accepted: [{ path, relativePath: path.endsWith("alias.ts") ? "src/real.ts" : "src/api.ts" }], refused: [] };
    },
  };
  const base = { service, workspaceKey: "/r", workspacePath: "/r", previous: "a\n", saved: "b\n" };
  assert.equal(await recordCheckedEdit({ ...base, path: "/r/.env" }), false, "a secret name is refused before asking the Host");
  assert.equal(await recordCheckedEdit({ ...base, path: "/r/config/credentials.json" }), false);
  assert.equal(asked.length, 0);
  assert.equal(await recordCheckedEdit({ ...base, path: "/r/src/link.ts" }), false, "the Host refused a link out of the project");
  assert.equal(await recordCheckedEdit({ ...base, path: "/r/src/alias.ts" }), true);
  assert.deepEqual(useEditFlowStore.getState().workspaces["/r"]!.files.map((file) => file.relativePath), ["src/real.ts"]);
  const broken = { checkEditFlowPaths: async () => Promise.reject(new Error("host gone")) };
  assert.equal(await recordCheckedEdit({ ...base, service: broken, path: "/r/src/api.ts" }), false, "a failed check records nothing");
  useEditFlowStore.getState().clear("/r");
});

test("at most 5 projects are tracked and closing a project's tab drops its tracking", () => {
  const entry = (savedAt: number): WorkspaceEdits => ({
    files: [{ path: "/x/a.ts", relativePath: "a.ts", base: "a", latest: "b", savedAt }],
    revision: 1,
    synthesis: null,
    autoRevision: 0,
  });
  const six = Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`/p${n}`, entry(n === 6 ? 0 : n * 10)]));
  assert.deepEqual(Object.keys(boundTrackedWorkspaces(six, "/p6")).sort(), ["/p2", "/p3", "/p4", "/p5", "/p6"], "the oldest other project is dropped");
  for (const n of [1, 2, 3, 4, 5, 6]) useEditFlowStore.getState().record(`/w${n}`, { path: `/w${n}/a.ts`, relativePath: "a.ts", previous: "a", saved: `b${n}` });
  assert.equal(Object.keys(useEditFlowStore.getState().workspaces).length, 5);
  const keys = openWorkspaceKeys([
    { kind: "workspace", workspacePath: "/w6" },
    { kind: "workspace", workspacePath: "/other", workspaceIdentity: "remote:ssh:h:/w5" },
    { kind: "settings" },
  ]);
  assert.deepEqual([...keys], ["/w6", "remote:ssh:h:/w5"]);
  useEditFlowStore.getState().retain(keys);
  assert.deepEqual(Object.keys(useEditFlowStore.getState().workspaces), ["/w6"]);
  useEditFlowStore.getState().clear("/w6");
});

test("Continue with agent sends exactly the intent, the steps and the tracked files' diffs", async () => {
  const sent: string[] = [];
  const service = {
    describe: async () => ({ available: true, providerId: "local", providerName: "Local", modelId: "m", local: true, path: "chat" as const }),
    complete: async () => ({ status: "empty" as const, latencyMs: 0 }),
    suggestEdit: async () => ({ status: "empty" as const, latencyMs: 0 }),
    synthesizeEditFlow: async () => ({
      status: "ok" as const,
      intent: "Renaming fetchUser",
      steps: [{ title: "Update settings.ts", path: "src/settings.ts" }],
      providerId: "local",
      modelId: "m",
      latencyMs: 1,
    }),
    checkEditFlowPaths: async () => ({ accepted: [], refused: [] }),
    cancel: async () => undefined,
  } satisfies IEditorCompletionService;
  useFileEditorSettings.getState().update({ aiCompletions: false });
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <EditFlowPanel
          workspaceKey="/q"
          workspaceRoot="/q"
          service={service}
          sendToTask={async (text) => {
            sent.push(text);
            return true;
          }}
        />,
      );
    });
    await act(async () => {
      useEditFlowStore.getState().record("/q", { path: "/q/src/api.ts", relativePath: "src/api.ts", previous: "export function fetchUser() {}\n", saved: "export function loadUser() {}\n" });
      useEditFlowStore.getState().record("/q", { path: "/q/src/profile.ts", relativePath: "src/profile.ts", previous: "fetchUser();\n", saved: "loadUser();\n" });
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-testid=file-editor-edit-flow-suggest]")!.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-testid=file-editor-edit-flow-continue]")!.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.deepEqual(sent, [
      [
        "Continue the change I started by hand across these files.",
        "",
        "What I am doing: Renaming fetchUser",
        "",
        "Remaining steps:",
        "1. Update settings.ts (src/settings.ts)",
        "",
        "My edits so far:",
        "```diff",
        "--- a/src/api.ts",
        "+++ b/src/api.ts",
        "@@ -1,2 +1,2 @@",
        "-export function fetchUser() {}",
        "+export function loadUser() {}",
        " ",
        "--- a/src/profile.ts",
        "+++ b/src/profile.ts",
        "@@ -1,2 +1,2 @@",
        "-fetchUser();",
        "+loadUser();",
        " ",
        "```",
      ].join("\n"),
    ]);
    assert.equal(container.querySelector("[data-testid=file-editor-edit-flow-continue]")?.textContent, "Sent to the task");
  } finally {
    await act(async () => root.unmount());
    useEditFlowStore.getState().clear("/q");
  }
});
