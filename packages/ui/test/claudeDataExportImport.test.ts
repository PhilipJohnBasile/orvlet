import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, StrictMode } from "react";
import { JSDOM } from "jsdom";
import type { IOrvletTaskService } from "@orvlet/services";
import type { ClaudeExportInspection } from "@orvlet/shared/claude-data-export";
import { useClaudeDataExportImport } from "../src/project-authoring/useClaudeDataExportImport.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const preview = (token = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"): ClaudeExportInspection => ({
  token,
  fileName: "export.zip",
  sha256: "a".repeat(64),
  expiresAt: Date.now() + 900_000,
  rows: [],
});
async function harness() {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const names = ["window", "document", "navigator", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of names)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : (dom.window as unknown as Record<string, unknown>)[name],
    });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  return {
    root,
    async dispose() {
      await act(async () => root.unmount());
      dom.window.close();
      for (const name of names) {
        const old = prior.get(name);
        if (old) Object.defineProperty(globalThis, name, old);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

test("StrictMode review, rapid commit, partial receipt, clear and unmount use one owner", async () => {
  const env = await harness();
  let inspections = 0,
    commits = 0;
  const releases: string[] = [];
  const gate = deferred<{ results: Array<{ entryId: string; taskId: string }> }>();
  const service = {
    async inspectClaudeDataExport() {
      inspections++;
      return preview();
    },
    async importClaudeDataExport() {
      commits++;
      return gate.promise;
    },
    async releaseClaudeDataExport(input: { token: string }) {
      releases.push(input.token);
    },
  } as unknown as IOrvletTaskService;
  let hook!: ReturnType<typeof useClaudeDataExportImport>;
  function Probe() {
    hook = useClaudeDataExportImport(service, { workspacePath: "/local" });
    return null;
  }
  try {
    await act(async () => env.root.render(createElement(StrictMode, null, createElement(Probe))));
    await act(async () => {
      await hook.inspect("/archive.zip");
    });
    assert.equal(inspections, 1);
    assert.equal(hook.inspection?.token, preview().token);
    let first!: Promise<void>, second!: Promise<void>;
    await act(async () => {
      first = hook.commit(["0:0"], async () => undefined);
      second = hook.commit(["0:0"], async () => undefined);
    });
    assert.equal(commits, 1);
    assert.equal(hook.busy, true);
    await act(async () => {
      gate.resolve({ results: [{ entryId: "0:0", taskId: "saved" }] });
      await Promise.all([first, second]);
    });
    assert.deepEqual(hook.results, [{ entryId: "0:0", taskId: "saved" }]);
    await act(async () => hook.clear());
    assert.equal(releases.length, 1);
    assert.equal(hook.inspection, null);
    await act(async () => {
      await hook.inspect("/archive.zip");
    });
  } finally {
    await env.dispose();
  }
  assert.equal(releases.length, 2);
});

test("owner replacement and unmount discard stale inspection and never commit to a new destination", async () => {
  const env = await harness();
  const first = deferred<ClaudeExportInspection>();
  const releases: string[] = [];
  let commits = 0;
  const service = {
    inspectClaudeDataExport: ({ workspacePath }: { workspacePath: string }) =>
      workspacePath === "/first"
        ? first.promise
        : Promise.resolve(preview("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")),
    async releaseClaudeDataExport({ workspacePath }: { workspacePath: string }) {
      releases.push(workspacePath);
    },
    async importClaudeDataExport() {
      commits++;
      return { results: [] };
    },
  } as unknown as IOrvletTaskService;
  let hook!: ReturnType<typeof useClaudeDataExportImport>;
  function Probe({ path }: { path: string }) {
    hook = useClaudeDataExportImport(service, { workspacePath: path });
    return null;
  }
  try {
    await act(async () => env.root.render(createElement(Probe, { path: "/first" })));
    let pending!: Promise<void>;
    await act(async () => {
      pending = hook.inspect("/archive.zip");
    });
    const staleCommit = hook.commit,
      staleInspect = hook.inspect;
    await act(async () => env.root.render(createElement(Probe, { path: "/second" })));
    await act(async () => {
      await hook.inspect("/archive.zip");
    });
    assert.equal(hook.inspection?.token, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    await act(async () => {
      first.resolve(preview());
      await pending;
      await staleCommit(["0:0"], async () => undefined);
      await staleInspect("/ignored.zip");
    });
    assert.equal(hook.inspection?.token, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    assert.equal(commits, 0);
    assert.deepEqual(releases, ["/first"]);
  } finally {
    await env.dispose();
  }
  assert.deepEqual(releases, ["/first", "/second"]);
});
