import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, StrictMode } from "react";
import { JSDOM } from "jsdom";
import type { IServiceAccessor, IGitService } from "@orvlet/services";
import type { GitConflictPreviewTargets, GitConflictPreviewResult } from "@orvlet/shared";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const head = "a".repeat(40),
  target = "b".repeat(40),
  other = "c".repeat(40);
const snapshot: GitConflictPreviewTargets = {
  repoRoot: "/same",
  gitDirectory: "/same/.git",
  repositoryId: "f".repeat(64),
  headCommitId: head,
  headRef: "refs/heads/main",
  truncated: false,
  targets: [
    { ref: "refs/heads/target", name: "target", commitId: target },
    { ref: "refs/heads/other", name: "other", commitId: other },
  ],
};
const result: GitConflictPreviewResult = {
  headCommitId: head,
  targetCommitId: target,
  targetRef: "refs/heads/target",
  status: "clean",
  reason: "clean",
  conflicts: [],
  messages: [],
  computedAt: 1,
};

test("preview scopes same-path Hosts, selection, duplicate requests, refresh, mismatched replies and unmount", async () => {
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
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { useGitConflictPreview } = await import("../src/git-graph/useGitConflictPreview.js");
  const root = createRoot(document.getElementById("root")!);
  const alphaRead = deferred<GitConflictPreviewTargets>(),
    betaRead = deferred<GitConflictPreviewTargets>();
  let next = deferred<GitConflictPreviewResult>();
  const calls: string[] = [];
  const alpha = {
    getConflictPreviewTargets: () => alphaRead.promise,
    previewBranchConflicts: () => {
      calls.push("alpha");
      return next.promise;
    },
  } as unknown as IGitService;
  const beta = {
    getConflictPreviewTargets: () => betaRead.promise,
    previewBranchConflicts: () => {
      calls.push("beta");
      return next.promise;
    },
  } as unknown as IGitService;
  let hook!: ReturnType<typeof useGitConflictPreview>;
  function Probe() {
    hook = useGitConflictPreview("/same");
    return null;
  }
  const render = (gitService: IGitService) =>
    act(async () =>
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(
            ServiceProvider,
            { services: { gitService } as IServiceAccessor },
            createElement(Probe),
          ),
        ),
      ),
    );
  try {
    await render(alpha);
    await render(beta);
    await act(async () => alphaRead.resolve(snapshot));
    assert.equal(hook.data, null);
    await act(async () => betaRead.resolve(snapshot));
    assert.equal(hook.loading, false);
    await act(async () => hook.select("refs/heads/target"));
    let pending!: Promise<void>;
    await act(async () => {
      pending = hook.compute();
      void hook.compute();
    });
    assert.deepEqual(calls, ["beta"]);
    await act(async () => hook.select("refs/heads/other"));
    await act(async () => {
      next.resolve(result);
      await pending;
    });
    assert.equal(hook.result, null, "selection change discards the old pinned result");
    assert.equal(hook.computing, false);
    await act(async () => hook.select("refs/heads/target"));
    next = deferred();
    await act(async () => {
      pending = hook.compute();
    });
    const oldCompute = hook.compute;
    await render(alpha);
    await act(async () => {
      next.resolve(result);
      await pending;
    });
    assert.equal(hook.result, null, "same path on another Host cannot accept a late result");
    await act(async () => oldCompute());
    assert.deepEqual(calls, ["beta", "beta"]);
    await act(async () => hook.select("refs/heads/target"));
    next = deferred();
    await act(async () => {
      pending = hook.compute();
    });
    await act(async () => {
      next.resolve({ ...result, targetCommitId: other });
      await pending;
    });
    assert.match(hook.error, /does not match/u);
    assert.equal(hook.result, null);
    await act(async () => hook.refresh());
    assert.equal(hook.error, "");
    assert.equal(hook.selectedRef, "");
    await act(async () => hook.select("refs/heads/target"));
    next = deferred();
    await act(async () => {
      pending = hook.compute();
    });
    await act(async () => root.unmount());
    await act(async () => {
      next.resolve(result);
      await pending;
    });
  } finally {
    dom.window.close();
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
