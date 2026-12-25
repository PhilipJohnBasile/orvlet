// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentWorkingSet.row2704.test.tsx
// The agent's working set (specs/agent-working-set.md; ledger row 2704): one list per workspace,
// Keep and Undo decisions, and the saved copy that survives a relaunch.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  AGENT_WORKING_SET_STORAGE_PREFIX,
  parseWorkingSet,
  useAgentWorkingSetStore,
  workingSetStorageKey,
} from "../src/file-editor/agentWorkingSet.js";

function withDom<T>(run: (dom: JSDOM) => T): T {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.test/" });
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: dom.window });
  try {
    return run(dom);
  } finally {
    if (priorWindow) Object.defineProperty(globalThis, "window", priorWindow);
    else Reflect.deleteProperty(globalThis, "window");
    dom.window.close();
  }
}

function reset() {
  useAgentWorkingSetStore.setState({ workspaces: {}, hydrated: {} });
}

test("a malformed saved working set is dropped whole, never partially restored", () => {
  assert.deepEqual(parseWorkingSet(null), { files: {}, order: [] });
  assert.deepEqual(parseWorkingSet("{not json"), { files: {}, order: [] });
  assert.deepEqual(parseWorkingSet(JSON.stringify({ files: "nope" })), { files: {}, order: [] });
  const valid = { path: "/p/a.ts", relativePath: "a.ts", before: "one\n", after: "two\n", editedAt: 5, decision: "kept", decidedAt: 6 };
  const parsed = parseWorkingSet(JSON.stringify({ version: 1, files: [valid, { path: 3 }] }));
  assert.deepEqual(parsed.files["/p/a.ts"], valid);
  assert.equal(parsed.order.length, 1);
  assert.equal(Object.keys(parsed.files).length, 1);
});

test("record keeps the first before text, a new edit clears the decision, and Keep/Undo persist", () => {
  withDom((dom) => {
    reset();
    const workspaceKey = "/p";
    const store = useAgentWorkingSetStore.getState();
    store.record({ workspaceKey, path: "/p/a.ts", relativePath: "a.ts", before: "one\n", after: "two\n" });
    store.record({ workspaceKey, path: "/p/b.ts", relativePath: "b.ts", before: "b\n", after: "B\n" });
    store.keep(workspaceKey, "/p/a.ts");
    store.markUndone(workspaceKey, "/p/b.ts");
    assert.equal(useAgentWorkingSetStore.getState().workspaces[workspaceKey]?.files["/p/a.ts"]?.decision, "kept");
    assert.equal(useAgentWorkingSetStore.getState().workspaces[workspaceKey]?.files["/p/b.ts"]?.decision, "undone");

    // The saved copy holds both decisions and the before text Undo needs after a relaunch.
    const raw = dom.window.localStorage.getItem(workingSetStorageKey(workspaceKey));
    assert.ok(raw);
    assert.ok(workingSetStorageKey(workspaceKey).startsWith(AGENT_WORKING_SET_STORAGE_PREFIX));
    const saved = parseWorkingSet(raw);
    assert.equal(saved.files["/p/a.ts"]?.decision, "kept");
    assert.equal(saved.files["/p/b.ts"]?.decision, "undone");
    assert.equal(saved.files["/p/b.ts"]?.before, "b\n");
    assert.equal(saved.files["/p/b.ts"]?.after, "B\n");

    // A new agent edit of the kept file needs a new decision and keeps the first before.
    useAgentWorkingSetStore.getState().record({ workspaceKey, path: "/p/a.ts", relativePath: "a.ts", before: "two\n", after: "three\n" });
    const file = useAgentWorkingSetStore.getState().workspaces[workspaceKey]?.files["/p/a.ts"];
    assert.equal(file?.decision, null);
    assert.equal(file?.before, "one\n");
    assert.equal(file?.after, "three\n");
    assert.equal(useAgentWorkingSetStore.getState().workspaces[workspaceKey]?.order[0], "/p/a.ts");
  });
});

test("hydrate restores the saved decisions and keeps the newer in-memory copy", () => {
  withDom((dom) => {
    reset();
    const workspaceKey = "/p";
    const saved = {
      version: 1,
      files: [
        { path: "/p/old.ts", relativePath: "old.ts", before: "a\n", after: "b\n", editedAt: 1, decision: "kept", decidedAt: 2 },
      ],
    };
    dom.window.localStorage.setItem(workingSetStorageKey(workspaceKey), JSON.stringify(saved));
    useAgentWorkingSetStore.getState().record({ workspaceKey, path: "/p/new.ts", relativePath: "new.ts", before: "x\n", after: "y\n" });
    useAgentWorkingSetStore.getState().hydrate(workspaceKey);
    const workspace = useAgentWorkingSetStore.getState().workspaces[workspaceKey];
    assert.equal(workspace?.files["/p/old.ts"]?.decision, "kept");
    assert.equal(workspace?.files["/p/new.ts"]?.decision, null);
    assert.deepEqual(workspace?.order, ["/p/new.ts", "/p/old.ts"]);
  });
});

test("dismiss removes one file from the list and the saved copy", () => {
  withDom((dom) => {
    reset();
    const workspaceKey = "/p";
    useAgentWorkingSetStore.getState().record({ workspaceKey, path: "/p/a.ts", relativePath: "a.ts", before: "a\n", after: "b\n" });
    useAgentWorkingSetStore.getState().dismiss(workspaceKey, "/p/a.ts");
    assert.equal(useAgentWorkingSetStore.getState().workspaces[workspaceKey]?.files["/p/a.ts"], undefined);
    assert.deepEqual(parseWorkingSet(dom.window.localStorage.getItem(workingSetStorageKey(workspaceKey))).order, []);
  });
});
