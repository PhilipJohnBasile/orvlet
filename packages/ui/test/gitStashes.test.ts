import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, StrictMode } from "react";
import { JSDOM } from "jsdom";
import type { IServiceAccessor, IGitService } from "@orvlet/services";
import type { GitStashResult, GitStashPreview, GitStashMutationResult } from "@orvlet/shared";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const first = "a".repeat(40),
  second = "b".repeat(40);
const snapshot: GitStashResult = {
  repoRoot: "/same",
  gitDirectory: "/same/.git",
  repositoryId: "c".repeat(64),
  fingerprint: "d".repeat(64),
  entries: [
    { index: 0, commitId: first, message: "First" },
    { index: 1, commitId: second, message: "Second" },
  ],
  recoveries: [],
  truncated: false,
  recoveriesTruncated: false,
  conflicts: [],
  conflictsTruncated: false,
};
const preview = (commitId: string): GitStashPreview => ({
  commitId,
  sections: ["staged", "unstaged", "untracked"].map((kind) => ({
    kind: kind as "staged" | "unstaged" | "untracked",
    patch: commitId,
    truncated: false,
  })),
});

test("stash hook isolates same-path Hosts, preview order, duplicate admission, delayed replies and unmount", async () => {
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
  const { useGitStashes } = await import("../src/git-graph/useGitStashes.js");
  const root = createRoot(document.getElementById("root")!);
  const alphaRead = deferred<GitStashResult>(),
    betaRead = deferred<GitStashResult>();
  const firstPreview = deferred<GitStashPreview>(),
    secondPreview = deferred<GitStashPreview>();
  const mutation = deferred<GitStashMutationResult>();
  const finalMutation = deferred<GitStashMutationResult>();
  let writes = 0;
  const alpha = { getStashes: () => alphaRead.promise } as unknown as IGitService;
  const beta = {
    getStashes: () => betaRead.promise,
    getStashPreview: ({ commitId }: { commitId: string }) =>
      commitId === first ? firstPreview.promise : secondPreview.promise,
    mutateStash: () => {
      writes++;
      return writes === 1 ? mutation.promise : finalMutation.promise;
    },
  } as unknown as IGitService;
  let hook!: ReturnType<typeof useGitStashes>;
  function Probe() {
    hook = useGitStashes("/same");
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
    await act(async () => alphaRead.resolve({ ...snapshot, entries: [] }));
    assert.equal(hook.data, null);
    await act(async () => betaRead.resolve(snapshot));
    assert.equal(hook.data?.entries.length, 2);
    assert.equal(hook.loading, false);
    await act(async () => {
      void hook.select(hook.data!.entries[0]!);
    });
    await act(async () => {
      void hook.select(hook.data!.entries[1]!);
    });
    await act(async () => secondPreview.resolve(preview(second)));
    await act(async () => firstPreview.resolve(preview(first)));
    assert.equal(hook.preview?.commitId, second, "older preview must not replace selected stash");
    const action = {
      action: "drop" as const,
      index: 1,
      commitId: second,
      confirmed: true as const,
    };
    let pending!: Promise<void>;
    await act(async () => {
      pending = hook.mutate(action);
      void hook.mutate(action);
    });
    assert.equal(writes, 1);
    const oldMutate = hook.mutate;
    await render(alpha);
    assert.deepEqual(hook.data?.entries, []);
    await act(async () => {
      mutation.resolve({ status: "ok", message: "Deleted on beta" });
      await pending;
    });
    assert.equal(hook.message, "");
    assert.equal(hook.busy, false);
    await act(async () => oldMutate(action));
    assert.equal(writes, 1, "stale callback cannot admit another Host write");
    await render(beta);
    let finalPending!: Promise<void>;
    await act(async () => {
      finalPending = hook.mutate(action);
    });
    assert.equal(writes, 2);
    await act(async () => root.unmount());
    await act(async () => {
      finalMutation.resolve({ status: "ok", message: "Late unmounted result" });
      await finalPending;
    });
    await act(async () => hook.mutate(action));
    assert.equal(writes, 2, "unmounted callbacks cannot admit writes");
  } finally {
    dom.window.close();
    for (const name of names) {
      const value = prior.get(name);
      if (value) Object.defineProperty(globalThis, name, value);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
