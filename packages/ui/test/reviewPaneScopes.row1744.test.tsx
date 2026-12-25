// Row 1744 (specs/review-and-diff.md, "Scopes"): the Review pane's One commit and Branch-against-a-
// chosen-base scopes read the real Host diff of a real repository, and Last turn reads the task's
// last agent turn through its conversation connection (a fake agent connection that serves one
// projection snapshot and its recorded file changes).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IGitService, IServiceAccessor } from "@orvlet/services";
import { V4_WIRE_PROTOCOL_VERSION, type ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import type { GitPaneDataset } from "../src/hooks/useGitRepository.js";
import { findLastAgentTurn, formatTurnFileChangePatch, lastTurnItemsToDataset } from "../src/GitPane/reviewScopes.js";
import { useLastTurnChanges, useRecentCommits, useRevisionScope, type ReviewScopeState } from "../src/GitPane/useReviewScopes.js";
import { acquireWorkspaceConnection } from "../src/v4/workspaceConnectionRegistry.js";
import { createGitService } from "../../services/src/git/gitService.js";
import { commitFiles, git, initRepo, useFixtureGitEnvironment } from "../../services/test/fixtures/gitRepoFixture.js";

function files(dataset: GitPaneDataset | null | undefined) {
  return (dataset?.sections ?? []).flatMap((section) =>
    section.changes.map((change) => `${change.workspaceRelativePath} +${change.added} -${change.removed}`),
  );
}

async function settle(predicate: () => boolean, label: string) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
  assert.fail(label);
}

test("row 1744: One commit shows that commit's diff, and Branch compares with the chosen base", async () => {
  const restoreEnv = useFixtureGitEnvironment();
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-review-scopes-")));
  const repo = await initRepo(join(base, "repo"));
  await git(repo, "config", "commit.gpgsign", "false");
  await commitFiles(repo, "initial", { "a.txt": "a\n", "b.txt": "b\n" });
  await git(repo, "branch", "-q", "release");
  const first = await commitFiles(repo, "change a", { "a.txt": "a\nA\n" });
  await commitFiles(repo, "change b", { "b.txt": "B\n" });
  await writeFile(join(repo, "uncommitted.txt"), "not part of any scope\n");
  const gitService = createGitService();
  let latest: { commit: ReviewScopeState; branch: ReviewScopeState; commits: string[] } | null = null;
  let commitTarget: string | null = null;
  function Harness({ target }: { target: string | null }) {
    const commits = useRecentCommits({ gitService: gitService as IGitService, workspacePath: repo, baseRef: "release", enabled: true, refreshToken: 0 });
    const commit = useRevisionScope({ gitService: gitService as IGitService, workspacePath: repo, sourceId: "commit", target: target ?? commits[0]?.sha ?? null, refreshToken: 0 });
    const branch = useRevisionScope({ gitService: gitService as IGitService, workspacePath: repo, sourceId: "branch", target: "release...HEAD", refreshToken: 0 });
    latest = { commit, branch, commits: commits.map((item) => item.subject) };
    return null;
  }
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const render = async () =>
    act(async () =>
      root.render(
        <ServiceProvider services={{ gitService } as unknown as IServiceAccessor}>
          <Harness target={commitTarget} />
        </ServiceProvider>,
      ),
    );
  try {
    await render();
    await settle(() => latest?.commit.status === "ready" && latest.branch.status === "ready", "scopes ready");
    assert.deepEqual(latest!.commits.slice(0, 3), ["change b", "change a"]);
    // Newest commit by default: only b.txt.
    assert.deepEqual(files(latest!.commit.dataset), ["b.txt +1 -1"]);
    assert.match(latest!.commit.dataset?.comparisonLabel ?? "", /^commit [0-9a-f]{7} \(change b\)$/);
    // The branch since the chosen base: both commits, never the uncommitted file.
    assert.deepEqual(files(latest!.branch.dataset), ["a.txt +1 -0", "b.txt +1 -1"]);
    assert.equal(latest!.branch.dataset?.readonly, true);
    assert.equal(latest!.branch.dataset?.comparisonBase, `release (${(await git(repo, "rev-parse", "release")).slice(0, 7)})`);
    const patch = latest!.branch.dataset!.sections[0]!.changes[0]!.diff?.patch ?? "";
    assert.match(patch, /\+A/);

    // Choosing another commit shows that commit's diff.
    commitTarget = first;
    await render();
    await settle(() => latest?.commit.status === "ready" && files(latest.commit.dataset)[0] === "a.txt +1 -0", "selected commit");
    assert.deepEqual(files(latest!.commit.dataset), ["a.txt +1 -0"]);
  } finally {
    await act(async () => root.unmount());
    gitService.disposeAll();
    restoreEnv();
    await rm(base, { recursive: true, force: true });
  }
});

test("row 1744: Last turn shows the files of the task's last agent turn with their patches", async () => {
  const fileChangeRequests: unknown[] = [];
  const agent = {
    async helloConversationV4() {
      return { kind: "hello", protocolVersion: V4_WIRE_PROTOCOL_VERSION, connectionId: "t", clientMode: "desktop-continuous", deliveryProfile: "continuous", serverTime: Date.now(), capabilities: { nativeDialogs: false, localTerminal: false, binaryFrames: false, compression: "none" }, auth: {} };
    },
    async initializeConversationV4() {},
    async subscribeConversationV4() {
      return { ack: { subscriptionId: "conversation-1", mode: "snapshot", logEpoch: "epoch" } };
    },
    async unsubscribeConversationV4() {},
    async conversationFileChangesV4(params: unknown) {
      fileChangeRequests.push(params);
      return {
        files: 2,
        additions: 3,
        deletions: 1,
        items: [
          { path: "/w/src/new.ts", additions: 2, deletions: 0, writeCount: 1, toolNames: ["Write"], patches: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: ["+one", "+two"] }] },
          { path: "/w/src/app.ts", additions: 1, deletions: 1, writeCount: 1, toolNames: ["Edit"], patches: [{ oldStart: 3, oldLines: 1, newStart: 3, newLines: 1, lines: ["-old", "+new"] }] },
        ],
      };
    },
    onDynamicConversationFrame: () => () => ({ dispose() {} }),
    onDynamicSessionsIndexFrame: () => () => ({ dispose() {} }),
    onAgentRuntimeRestarted: () => ({ dispose() {} }),
  };
  let latest: ReviewScopeState | null = null;
  function Harness() {
    latest = useLastTurnChanges({ workspacePath: "/w", sessionId: "task-1", enabled: true });
    return null;
  }
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const connection = acquireWorkspaceConnection({ workspacePath: "/w" }, agent as never);
  const lease = connection.layer.acquire("task-1");
  const turnRow = (rowId: number, entityId: string, extra: Record<string, unknown>) => ({
    rowId, turnId: entityId, entityId, createdAt: Date.now(), createdAtSeq: rowId, kind: "turnHeader", origin: "userInput", state: "completedSuccess", startedAt: Date.now(), ...extra,
  });
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={{ orvletAgentService: agent } as unknown as IServiceAccessor}>
          <TabStoreProvider>
            <Harness />
          </TabStoreProvider>
        </ServiceProvider>,
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    const snapshot = {
      protocolVersion: 1, sessionId: "task-1", logEpoch: "epoch", seq: 1, revision: 7, control: {}, availability: {}, inputRouting: {}, config: {}, usage: {}, queue: { items: [] }, pendingInteractions: [], pendingCommands: [], backgroundWorks: [], goal: null, plan: null,
      rows: {
        window: [
          turnRow(1, "turn-1", { fileChanges: { files: 1, additions: 5, deletions: 0 } }),
          turnRow(2, "turn-2", { fileChanges: { files: 2, additions: 3, deletions: 1 } }),
          turnRow(3, "launch", { executionKind: "controlOnly" }),
        ],
        firstRowId: 1,
        totalCount: 3,
      },
    } as unknown as ConversationSnapshot;
    lease.store.handleFrame(
      { topic: "conversation/task-1", subscriptionId: lease.store.getState().subscriptionId ?? "conversation-1", fromSeq: 0, toSeq: 1, sentAt: new Date().toISOString(), payload: { kind: "snapshot", snapshot } },
      { deliveryKind: "initial" },
    );
    await settle(() => latest?.status === "ready", "last turn ready");
    // The last agent turn is turn-2 (the control-only workflow launch after it is skipped).
    assert.equal(fileChangeRequests.length, 1);
    assert.deepEqual((fileChangeRequests[0] as { target: unknown }).target, { rowId: 2, entityId: "turn-2" });
    assert.equal((fileChangeRequests[0] as { baseRevision: number }).baseRevision, 7);
    assert.deepEqual(files(latest!.dataset), ["src/app.ts +1 -1", "src/new.ts +2 -0"]);
    const app = latest!.dataset!.sections[0]!.changes[0]!;
    assert.equal(app.diff?.patch, "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -3,1 +3,1 @@\n-old\n+new");
    assert.equal(latest!.dataset!.sections[0]!.changes[1]!.kind, "added");
  } finally {
    await act(async () => root.unmount());
    lease.release();
    connection.layer.dispose();
    connection.release();
  }
});

test("row 1744: pure scope helpers", () => {
  assert.equal(formatTurnFileChangePatch("a.ts", []), "");
  const rows = [
    { kind: "turnHeader", entityId: "t1", rowId: 1 },
    { kind: "userInput", rowId: 2 },
    { kind: "turnHeader", entityId: "t2", rowId: 3, executionKind: "controlOnly" },
  ] as never;
  assert.equal(findLastAgentTurn(rows)?.entityId, "t1");
  assert.deepEqual(lastTurnItemsToDataset("/w", [], null).sections, []);
});
