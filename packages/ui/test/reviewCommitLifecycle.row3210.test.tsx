// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2029 (specs/review-and-diff.md, "Guide rail"): the guide rail in the real Review pane: verdict, numbered reading order,
// Start, Next (N) and Back (P), disabled steps skipped, scrolling to the file or finding.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { GitDiffHunk, GitDiffFilePatch } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { StoreProvider } from "../src/store/StoreProvider.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { GitPane } from "../src/GitPane.js";
import type { GitPaneFileChange, GitPaneRepositoryState } from "../src/hooks/useGitRepository.js";

const unsubscribe = () => {};
const subscribe = () => unsubscribe;
const broadcastService = new Proxy({}, { get: () => subscribe }) as never;
// JSDOM has no layout; the virtualized file list needs a viewport and row heights to render rows.
const elementProto = testDom.window.HTMLElement.prototype as unknown as Record<string, unknown>;
for (const name of ["offsetHeight", "clientHeight"]) Object.defineProperty(elementProto, name, { configurable: true, get: () => 120 });
for (const name of ["offsetWidth", "clientWidth"]) Object.defineProperty(elementProto, name, { configurable: true, get: () => 600 });
elementProto.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 600, bottom: 120, width: 600, height: 120, toJSON: () => ({}) });
elementProto.scrollIntoView = () => {};
const noop = () => undefined;
const platform = new Proxy({ onSettingsChanged: subscribe }, { get: (target, name) => name === "onSettingsChanged" ? target.onSettingsChanged : name === "then" ? undefined : noop }) as never;
// Any service call returns something that is both an unsubscribe function and a promise of nothing.
const inertResult = (): unknown =>
  new Proxy(() => {}, {
    get: (_t, name) =>
      name === "then" ? (resolve?: (value: unknown) => unknown) => Promise.resolve(undefined).then(resolve) : name === Symbol.toPrimitive ? () => "" : inertResult,
    apply: () => inertResult(),
  });
const inertService = (): unknown => new Proxy({}, { get: (_t, name) => (name === "then" ? undefined : inertResult) });
const wait = (ms = 20) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const WORKSPACE = "/projects/guide";

function hunk(start: number, removed: string, added: string): GitDiffHunk {
  return {
    oldStart: start,
    oldLines: 1,
    newStart: start,
    newLines: 1,
    section: "",
    fingerprint: `fp-${start}-${added}`,
    lines: [
      { kind: "remove", text: removed, noNewlineAtEnd: false },
      { kind: "add", text: added, noNewlineAtEnd: false },
    ],
  };
}

const FILES: Record<string, GitDiffHunk[]> = {
  "a.ts": [hunk(1, "one", "ONE"), hunk(40, "two", "TWO")],
  "b.ts": [hunk(3, "three", "THREE")],
};

function change(path: string): GitPaneFileChange {
  return {
    path: `${WORKSPACE}/${path}`,
    repoRelativePath: path,
    workspaceRelativePath: path,
    kind: "modified",
    section: "unstaged",
    added: FILES[path]!.length,
    removed: FILES[path]!.length,
    isStaged: false,
    isUntracked: false,
    isConflicted: false,
    diff: null,
  };
}

function gitState(): GitPaneRepositoryState {
  const changes = Object.keys(FILES).map(change);
  const empty = (id: "staged" | "branch" | "commit" | "last-turn", readonly: boolean) => ({ id, readonly, sections: [], comparisonLabel: null, turnIndex: null });
  return {
    workspaceKey: WORKSPACE,
    summary: { isRepository: true, isGitAvailable: true, isDirty: true, ahead: 0, behind: 0, workspacePath: WORKSPACE } as never,
    identity: { userName: null, userEmail: null, nameSource: null, emailSource: null, scopeLabel: null } as never,
    placeholder: { enabled: false },
    loading: false,
    error: null,
    revision: 1,
    sourceOptions: [
      { id: "unstaged", count: changes.length, readonly: false, disabled: false },
      { id: "staged", count: 0, readonly: false, disabled: false },
      { id: "branch", count: 0, readonly: true, disabled: false },
      { id: "commit", count: 0, readonly: true, disabled: false },
      { id: "last-turn", count: 0, readonly: true, disabled: false },
    ],
    datasets: {
      unstaged: { id: "unstaged", readonly: false, sections: [{ id: "unstaged", changes }], comparisonLabel: null, turnIndex: null },
      staged: empty("staged", false),
      branch: empty("branch", true),
      commit: empty("commit", true),
      "last-turn": empty("last-turn", true),
    },
  } as GitPaneRepositoryState;
}

function services(): IServiceAccessor {
  const git = {
    getDiffHunks: async ({ path }: { path: string }) => {
      const name = path.split("/").pop()!;
      const file: GitDiffFilePatch = { headerLines: [], oldPath: name, newPath: name, isNewFile: false, isDeletedFile: false, isRename: false, isBinary: false, hunks: FILES[name] ?? [] };
      return { status: "ok", file };
    },
    getDiff: async ({ path }: { path: string }) => (await new Promise((resolve) => setTimeout(resolve, 40)), { path, availability: "patch", patch: `@@ ${path}\n-x\n+y\n`, beforeContent: null, afterContent: null }),
  };
  const gitService = new Proxy(git, { get: (target, name) => (name in target ? (target as Record<string | symbol, unknown>)[name] : async () => ({ ok: false })) });
  // Plan-step reviews (row 2028) mount in the same pane; none exist here.
  const planStepReviewService = { list: async () => [], onDidChange: () => ({ dispose() {} }) };
  const known: Record<string, unknown> = { gitService, planStepReviewService, reviewCommentService: { list: async () => [] } };
  // Stable identities: effects keyed on a service must not re-run on every render.
  return new Proxy(known, {
    get: (target, name) => {
      if (typeof name !== "string") return undefined;
      if (!(name in target)) target[name] = inertService();
      return target[name];
    },
  }) as unknown as IServiceAccessor;
}

import { useGitRepositoryFolder, selectGitRepositoryFolder } from "../src/hooks/useGitRepositoryFolder.js";
import { useReviewCommitLinks } from "../src/GitPane/useReviewCommitLinks.js";
import { registerReviewCommitLinkHandler, tryOpenReviewCommitLink } from "../src/GitPane/reviewCommitLinks.js";
import { MessageResponse } from "../src/components/ai-elements/message.js";
import type { IGitService } from "@orvlet/services";
Object.assign(globalThis, { DOMRect: testDom.window.DOMRect });
const SHA = "a".repeat(40);
const OLD = "b".repeat(40);
const LINK = `https://github.com/acme/repo/pull/1/commits/${OLD}`;
const fallbacks: string[] = [];
const openFallback = (url: string) => { fallbacks.push(url); };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

for (const additionalFolder of [null, "/projects/extra"]) {
test(`row 3210: mounted message to Host to pane selects outside 100 in ${additionalFolder ?? "primary"}, consumes command and wires totals`, async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const seen: string[] = [];
  let latestCommand: unknown;
  const qualificationPaths: string[] = [];
  const reviewPaths: string[] = [];
  let consumed = 0;
  const base = services();
  const methods = {
    getReviewBranchCommits: async () => ({ commits: Array.from({ length: 100 }, (_, i) => ({ sha: `${i}`.padStart(40, "0"), subject: `commit ${i}`, committedAt: "date" })), truncated: true, historyFallback: true, baseRef: "main", baseCommit: SHA }),
    getRevisionReviewDiff: async ({ target, workspacePath }: { target: string; workspacePath: string }) => {
      reviewPaths.push(workspacePath);
      seen.push(target);
      return { label: `commit ${target.slice(0, 7)}`, baseRef: SHA.slice(0, 12), headRef: target, baseCommit: SHA, headCommit: target, truncated: false,
        files: [{ path: "link.txt", kind: "modified", added: 3, removed: 1, patch: "diff --git a/link.txt b/link.txt\n--- a/link.txt\n+++ b/link.txt\n@@ -1 +1 @@\n-old\n+new\n" }] };
    },
    resolveReviewCommit: async ({ workspacePath }: { workspacePath: string }) => { qualificationPaths.push(workspacePath); return { local: true, commit: OLD, parent: SHA }; },
    getRemoteOrigins: async () => { throw new Error("supported host needs no origins"); },
  };
  const gitService = new Proxy(methods, { get: (target, name) => name in target ? target[name as keyof typeof target] : base.gitService[name as keyof IGitService] }) as unknown as IGitService;
  const systemService = { getProjectFolders: async () => ({ folders: additionalFolder ? [{ path: additionalFolder }] : [] }), setProjectFolders: async () => ({ folders: [] }) };
  const accessor = new Proxy(base, { get: (target, name) => name === "gitService" ? gitService : name === "systemService" ? systemService : target[name as keyof IServiceAccessor] });
  function Harness({ pane = true }: { pane?: boolean }) {
    const [source, setSource] = useState<"unstaged" | "commit">("unstaged");
    const openCommit = useCallback(() => setSource("commit"), []);
    const repository = useGitRepositoryFolder({ workspacePath: WORKSPACE });
    const { command, consume } = useReviewCommitLinks({ workspacePath: WORKSPACE, repositoryPath: repository.folder, rpcReady: true, gitService, openCommit });
    latestCommand = command;
    return <><MessageResponse workspacePath={WORKSPACE} onOpenExternalUrl={openFallback}>{`[commit](${LINK})`}</MessageResponse>
      {pane ? <GitPane workspacePath={WORKSPACE} gitState={gitState()} selectedSourceId={source} requestedCommit={command} onCommitConsumed={(id) => { consumed++; consume(id); }}
        fileChangeFindActiveIndex={-1} fileChangeFindNavigationRequestId={0} fileChangeFindQuery="" onFileChangeFindMatchCountChange={noop}
        onSelectSource={noop} onClose={noop} onRefresh={noop} /> : null}</>;
  }
  const render = async (pane = true) => act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={platform}><StoreProvider broadcastService={broadcastService}><TabStoreProvider><ServiceProvider services={accessor}><Harness pane={pane} /></ServiceProvider></TabStoreProvider></StoreProvider></PlatformProvider></OrvletIntlProvider>));
  try {
    await render(); await wait(30);
    if (additionalFolder) await act(async () => selectGitRepositoryFolder(WORKSPACE, additionalFolder));
    const button = container.querySelector('[data-markdown-href]')!;
    assert.ok(button);
    await act(async () => { button.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })); });
    await wait(100);
    assert.ok(seen.includes(OLD));
    assert.equal(latestCommand, null);
    assert.equal(consumed, 1);
    assert.deepEqual(qualificationPaths, [additionalFolder ?? WORKSPACE]);
    assert.ok(reviewPaths.every((path) => path === (additionalFolder ?? WORKSPACE)));
    assert.match(container.querySelector('[data-testid="git-scope-commit"]')?.textContent ?? "", /Opened from a link/u);
    const totals = container.querySelector('[data-testid="git-review-totals"]');
    assert.match(totals?.textContent ?? "", /1 file changed.*\+3.*-1/su);
    assert.match(totals?.getAttribute("data-comparison-base") ?? "", new RegExp(SHA.slice(0, 12)));
    await render(false); await render(true); await wait(50);
    assert.equal(latestCommand, null);
    assert.match(container.querySelector('[data-testid="git-scope-history-fallback"]')?.textContent ?? "", /Showing recent HEAD history/u);
    assert.doesNotMatch(container.querySelector('[data-testid="git-scope-commit"]')?.textContent ?? "", /Opened from a link/u);
  } finally { await act(async () => root.unmount()); selectGitRepositoryFolder(WORKSPACE, WORKSPACE); }
});

}

test("row 3210: mounted admission guards workspace, session, reconnect, successive links and unmount", async () => {
  const root = createRoot(testDom.window.document.getElementById("root")!);
  type Result = { local: boolean; commit: string | null; parent: string | null };
  const pending: Array<ReturnType<typeof deferred<Result>>> = [];
  let reads = 0; let opens = 0;
  const openCommit = () => { opens += 1; };
  const gitService = {
    resolveReviewCommit: () => { reads += 1; const d = deferred<Result>(); pending.push(d); return d.promise; },
    getRemoteOrigins: async () => { throw new Error("unexpected origins"); },
  } as unknown as IGitService;
  function Harness({ identity = "remote:a", session = "s1", ready = true }: { identity?: string; session?: string; ready?: boolean }) {
    useReviewCommitLinks({ workspacePath: "/same", workspaceIdentity: identity, remoteSessionId: session, rpcReady: ready, gitService, openCommit });
    return null;
  }
  const render = async (props = {}) => act(async () => root.render(<Harness {...props} />));
  const request = (url = LINK, identity = "remote:a", session = "s1") => tryOpenReviewCommitLink({ url, workspacePath: "/same", workspaceIdentity: identity, workspaceRemoteSessionId: session });
  try {
    await render();
    assert.deepEqual(await request(LINK, "remote:b"), { handled: false });
    assert.deepEqual(await request(LINK, "remote:a", "wrong"), { handled: false });
    assert.equal(reads, 0);
    let first = request();
    assert.deepEqual(await request("https://example.test/ordinary"), { handled: false });
    await act(async () => { pending[0]!.resolve({ local: true, commit: OLD, parent: SHA }); await first; });
    assert.equal(opens, 1, "ordinary links do not invalidate commit clicks");
    first = request(); await render({ identity: "remote:b" });
    pending[1]!.resolve({ local: true, commit: OLD, parent: SHA });
    assert.deepEqual(await first, { handled: true }); assert.equal(opens, 1);
    await render(); first = request(); await render({ ready: false });
    pending[2]!.resolve({ local: false, commit: null, parent: null });
    assert.deepEqual(await first, { handled: true }, "stale PR fallback is swallowed");
    assert.deepEqual(await request(), { handled: false }); assert.equal(reads, 3);
    await render({ session: "s2" }); assert.deepEqual(await request(), { handled: false });
    first = request(LINK, "remote:a", "s2"); const second = request(LINK, "remote:a", "s2");
    await act(async () => { pending[4]!.resolve({ local: true, commit: SHA, parent: OLD }); await second; });
    pending[3]!.resolve({ local: false, commit: null, parent: null });
    assert.deepEqual(await first, { handled: true }); assert.equal(opens, 2);
    first = request(LINK, "remote:a", "s2"); await act(async () => root.unmount());
    pending[5]!.resolve({ local: false, commit: null, parent: null });
    assert.deepEqual(await first, { handled: true }); assert.equal(opens, 2);
  } finally { await act(async () => root.unmount()); }
});

import { appSettingsSchema } from "@orvlet/shared";

test("row 3210: mounted modifiers/context actions keep routing and delayed fallback dies on unmount", async () => {
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const external: string[] = [];
  let intercepted = 0;
  const pending = deferred<{ handled: false; redirectUrl: string }>();
  const dispose = registerReviewCommitLinkHandler(async () => { intercepted += 1; return pending.promise; });
  const base = services();
  const settings = appSettingsSchema.parse({ browserLinkRouting: "built-in", browserLinkRoutingHosts: { "github.com": "built-in" } });
  const accessor = new Proxy(base, { get: (target, name) => name === "settingService" ? settingService : target[name as keyof IServiceAccessor] });
  const settingService = { get: async () => settings };
  const testPlatform = { openExternal: (url: string) => { external.push(url); } } as never;
  const render = () => act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={testPlatform}><ServiceProvider services={accessor}><MessageResponse workspacePath={WORKSPACE} onOpenExternalUrl={openFallback}>{`[commit](${LINK})`}</MessageResponse></ServiceProvider></PlatformProvider></OrvletIntlProvider>));
  const click = async (options: MouseEventInit = {}) => act(async () => {
    testDom.window.document.querySelector('[data-markdown-href]')!.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true, ...options }));
  });
  try {
    fallbacks.length = 0;
    await render(); await wait();
    await click({ shiftKey: true }); await click({ altKey: true });
    assert.deepEqual(fallbacks, [LINK, LINK], "Shift/Alt follow the configured in-app route");
    await click({ metaKey: true }); await click({ ctrlKey: true });
    assert.deepEqual(external, [LINK, LINK]); assert.equal(intercepted, 0);
    const context = async (label: string) => {
      await act(async () => testDom.window.document.querySelector('[data-markdown-href]')!.dispatchEvent(new testDom.window.MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })));
      const item = [...testDom.window.document.querySelectorAll('[role="menuitem"]')].find((node) => node.textContent?.trim() === label);
      assert.ok(item, label);
      await act(async () => item.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    };
    await context("Open");
    await context("Open in browser");
    assert.equal(intercepted, 0);
    assert.equal(fallbacks.length, 3);
    assert.equal(external.length, 3);
    await click(); assert.equal(intercepted, 1);
    await act(async () => root.unmount());
    pending.resolve({ handled: false, redirectUrl: "https://github.com/acme/repo/pull/1" });
    await wait();
    assert.equal(fallbacks.length, 3); assert.equal(external.length, 3);
  } finally { dispose(); await act(async () => root.unmount()); }
});

test("row 3210: self-hosted origin discovery is lazy and stale discovery cannot dispatch Git", async () => {
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const origins = deferred<{ origins: Array<{ origin: string }> }>();
  let originReads = 0; let commitReads = 0;
  const gitService = {
    getRemoteOrigins: () => { originReads += 1; return origins.promise; },
    resolveReviewCommit: async () => { commitReads += 1; return { local: true, commit: SHA, parent: OLD }; },
  } as unknown as IGitService;
  const openCommit = () => { throw new Error("stale must not open"); };
  function Harness({ session }: { session: string }) {
    useReviewCommitLinks({ workspacePath: "/same", workspaceIdentity: "remote:a", remoteSessionId: session, rpcReady: true, gitService, openCommit });
    return null;
  }
  try {
    await act(async () => root.render(<Harness session="s1" />));
    const pending = tryOpenReviewCommitLink({ url: `https://forge.example.test/a/b/commit/${SHA}`, workspacePath: "/same", workspaceIdentity: "remote:a", workspaceRemoteSessionId: "s1" });
    assert.equal(originReads, 1); assert.equal(commitReads, 0);
    await act(async () => root.render(<Harness session="s2" />));
    origins.resolve({ origins: [{ origin: "forge.example.test/a/b" }] });
    assert.deepEqual(await pending, { handled: true });
    assert.equal(commitReads, 0);
  } finally { await act(async () => root.unmount()); }
});

test("selected repository changes invalidate pending commit resolution within one project", async () => {
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const pending = deferred<{ local: boolean; commit: string; parent: string }>();
  const paths: string[] = [];
  let opens = 0;
  const gitService = { resolveReviewCommit: ({ workspacePath }: { workspacePath: string }) => { paths.push(workspacePath); return pending.promise; } } as unknown as IGitService;
  const openCommit = () => { opens++; };
  function Harness({ repositoryPath }: { repositoryPath: string }) {
    useReviewCommitLinks({ workspacePath: WORKSPACE, repositoryPath, rpcReady: true, gitService, openCommit });
    return null;
  }
  try {
    await act(async () => root.render(<Harness repositoryPath="/projects/extra" />));
    const click = tryOpenReviewCommitLink({ url: LINK, workspacePath: WORKSPACE });
    await act(async () => root.render(<Harness repositoryPath={WORKSPACE} />));
    await act(async () => { pending.resolve({ local: true, commit: OLD, parent: SHA }); await click; });
    assert.deepEqual(paths, ["/projects/extra"]);
    assert.equal(opens, 0);
  } finally { await act(async () => root.unmount()); }
});
