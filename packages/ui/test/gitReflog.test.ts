import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, StrictMode } from "react";
import { JSDOM } from "jsdom";
import type { IServiceAccessor, IGitService } from "@orvlet/services";
import type { GitReflogResult, GitReflogRecoveryResult } from "@orvlet/shared";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const commitId = "a".repeat(40);
const snapshot: GitReflogResult = {
  repoRoot: "/same",
  gitDirectory: "/same/.git",
  repositoryId: "f".repeat(64),
  entries: [{ commitId, selector: "HEAD@{date}", message: "Lost commit" }],
  truncated: false,
};

test("reflog UI scopes same-path Hosts, duplicate admission, late results, unmount and StrictMode", async () => {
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
  const { useGitReflog } = await import("../src/git-graph/useGitReflog.js");
  const root = createRoot(document.getElementById("root")!);
  const alphaRead = deferred<GitReflogResult>();
  const betaRead = deferred<GitReflogResult>();
  const betaRecovery = deferred<GitReflogRecoveryResult>();
  const alphaRecovery = deferred<GitReflogRecoveryResult>();
  const writes: string[] = [];
  const alpha = {
    getReflog: () => alphaRead.promise,
    recoverReflogCommit: () => {
      writes.push("alpha");
      return alphaRecovery.promise;
    },
  } as unknown as IGitService;
  const beta = {
    getReflog: () => betaRead.promise,
    recoverReflogCommit: () => {
      writes.push("beta");
      return betaRecovery.promise;
    },
  } as unknown as IGitService;
  let hook!: ReturnType<typeof useGitReflog>;
  function Probe() {
    hook = useGitReflog("/same");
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
    assert.equal(hook.data, null, "late alpha read cannot populate beta with the same path");
    await act(async () =>
      betaRead.resolve({ ...snapshot, entries: [{ ...snapshot.entries[0]!, message: "Beta" }] }),
    );
    assert.equal(hook.data?.entries[0]?.message, "Beta");
    assert.equal(hook.loading, false, "StrictMode cleanup must not leave the owner invalidated");
    let first!: Promise<void>;
    await act(async () => {
      first = hook.recover(commitId, "recovered");
      void hook.recover(commitId, "duplicate");
    });
    assert.deepEqual(writes, ["beta"]);
    const oldRecover = hook.recover;
    await render(alpha);
    assert.equal(hook.data?.entries[0]?.message, "Lost commit");
    await act(async () => {
      betaRecovery.resolve({ branchName: "recovered", commitId });
      await first;
    });
    assert.equal(hook.success, "", "late beta success cannot announce a branch in alpha");
    await act(async () => oldRecover(commitId, "stale-callback"));
    assert.deepEqual(writes, ["beta"], "stale callbacks cannot admit new mutations");
    let last!: Promise<void>;
    await act(async () => {
      last = hook.recover(commitId, "alpha-recovery");
    });
    assert.deepEqual(writes, ["beta", "alpha"]);
    await act(async () => root.unmount());
    await act(async () => {
      alphaRecovery.resolve({ branchName: "alpha-recovery", commitId });
      await last;
    });
  } finally {
    dom.window.close();
    for (const name of names) {
      const value = prior.get(name);
      if (value) Object.defineProperty(globalThis, name, value);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
