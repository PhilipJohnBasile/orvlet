// Row 1767 (specs/multi-folder-projects.md, "Git panel"; specs/review-and-diff.md, "Scopes"): in a
// project with several Git folders the Folder picker shows each repository's added/removed lines
// (real repositories), and Last turn lists the agent's changes of every folder at once.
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
import { displayPathInFolders } from "../src/GitPane/reviewScopes.js";
import { useFolderChangeCounts, useLastTurnChanges, type ReviewScopeState } from "../src/GitPane/useReviewScopes.js";
import { acquireWorkspaceConnection } from "../src/v4/workspaceConnectionRegistry.js";
import { createGitService } from "../../services/src/git/gitService.js";
import { commitFiles, git, initRepo, useFixtureGitEnvironment } from "../../services/test/fixtures/gitRepoFixture.js";

async function settle(predicate: () => boolean, label: string) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
  assert.fail(label);
}

test("row 1767: the Folder picker counts each repository's added and removed lines", async () => {
  const restoreEnv = useFixtureGitEnvironment();
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-multi-folder-review-")));
  const app = await initRepo(join(base, "app"));
  const lib = await initRepo(join(base, "lib"));
  for (const repo of [app, lib]) await git(repo, "config", "commit.gpgsign", "false");
  await commitFiles(app, "initial", { "main.ts": "one\ntwo\nthree\n" });
  await commitFiles(lib, "initial", { "index.ts": "a\n" });
  await writeFile(join(app, "main.ts"), "one\nTWO\nthree\nfour\n");
  await writeFile(join(lib, "index.ts"), "a\nb\nc\n");
  await git(lib, "add", "index.ts");
  const gitService = createGitService();
  let counts: ReadonlyMap<string, { added: number; removed: number }> = new Map();
  function Harness() {
    counts = useFolderChangeCounts({ gitService: gitService as IGitService, folders: [app, lib], refreshToken: 0 });
    return null;
  }
  const root = createRoot(testDom.window.document.getElementById("root")!);
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={{ gitService } as unknown as IServiceAccessor}>
          <Harness />
        </ServiceProvider>,
      ),
    );
    await settle(() => counts.size === 2, "counts for both folders");
    assert.deepEqual(counts.get(app), { added: 2, removed: 1 });
    assert.deepEqual(counts.get(lib), { added: 2, removed: 0 }, "staged changes count too");
  } finally {
    await act(async () => root.unmount());
    gitService.disposeAll();
    restoreEnv();
    await rm(base, { recursive: true, force: true });
  }
});

test("row 1767: Last turn lists the agent's changes in every folder at once, named by folder", async () => {
  const agent = {
    async helloConversationV4() {
      return { kind: "hello", protocolVersion: V4_WIRE_PROTOCOL_VERSION, connectionId: "t", clientMode: "desktop-continuous", deliveryProfile: "continuous", serverTime: Date.now(), capabilities: { nativeDialogs: false, localTerminal: false, binaryFrames: false, compression: "none" }, auth: {} };
    },
    async initializeConversationV4() {},
    async subscribeConversationV4() {
      return { ack: { subscriptionId: "conversation-1", mode: "snapshot", logEpoch: "epoch" } };
    },
    async unsubscribeConversationV4() {},
    async conversationFileChangesV4() {
      return {
        files: 2,
        additions: 2,
        deletions: 1,
        items: [
          { path: "/projects/app/src/main.ts", additions: 1, deletions: 1, writeCount: 1, toolNames: ["Edit"], patches: [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ["-two", "+TWO"] }] },
          { path: "/projects/lib/index.ts", additions: 1, deletions: 0, writeCount: 1, toolNames: ["Edit"], patches: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [" a", "+b"] }] },
        ],
      };
    },
    onDynamicConversationFrame: () => () => ({ dispose() {} }),
    onDynamicSessionsIndexFrame: () => () => ({ dispose() {} }),
    onAgentRuntimeRestarted: () => ({ dispose() {} }),
  };
  let latest: ReviewScopeState | null = null;
  function Harness() {
    latest = useLastTurnChanges({ workspacePath: "/projects/app", sessionId: "task-9", enabled: true, folders: ["/projects/app", "/projects/lib"] });
    return null;
  }
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const connection = acquireWorkspaceConnection({ workspacePath: "/projects/app" }, agent as never);
  const lease = connection.layer.acquire("task-9");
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
      protocolVersion: 1, sessionId: "task-9", logEpoch: "epoch", seq: 1, revision: 3, control: {}, availability: {}, inputRouting: {}, config: {}, usage: {}, queue: { items: [] }, pendingInteractions: [], pendingCommands: [], backgroundWorks: [], goal: null, plan: null,
      rows: {
        window: [{ rowId: 1, turnId: "turn-1", entityId: "turn-1", createdAt: Date.now(), createdAtSeq: 1, kind: "turnHeader", origin: "userInput", state: "completedSuccess", startedAt: Date.now(), fileChanges: { files: 2, additions: 2, deletions: 1 } }],
        firstRowId: 1,
        totalCount: 1,
      },
    } as unknown as ConversationSnapshot;
    lease.store.handleFrame(
      { topic: "conversation/task-9", subscriptionId: lease.store.getState().subscriptionId ?? "conversation-1", fromSeq: 0, toSeq: 1, sentAt: new Date().toISOString(), payload: { kind: "snapshot", snapshot } },
      { deliveryKind: "initial" },
    );
    await settle(() => latest?.status === "ready", "last turn ready");
    const changes = latest!.dataset!.sections.flatMap((section) => section.changes);
    assert.deepEqual(
      changes.map((change) => [change.workspaceRelativePath, change.path, change.added, change.removed]),
      [
        ["lib/index.ts", "/projects/lib/index.ts", 1, 0],
        ["src/main.ts", "/projects/app/src/main.ts", 1, 1],
      ],
    );
    assert.equal(latest!.dataset!.comparisonLabel, "the agent's last turn in all 2 folders");
    assert.match(changes[0]!.diff?.patch ?? "", /^--- a\/lib\/index\.ts\n\+\+\+ b\/lib\/index\.ts\n@@ -1,1 \+1,2 @@\n a\n\+b$/);
  } finally {
    await act(async () => root.unmount());
    lease.release();
    connection.layer.dispose();
    connection.release();
  }
});

test("row 1767: display paths per folder", () => {
  const folders = ["/p/app", "/p/app-lib", "/p/app/vendor/nested"];
  assert.equal(displayPathInFolders("/p/app", folders, "/p/app/src/a.ts"), "src/a.ts");
  assert.equal(displayPathInFolders("/p/app", folders, "/p/app-lib/x.ts"), "app-lib/x.ts");
  assert.equal(displayPathInFolders("/p/app", folders, "/p/app/vendor/nested/y.ts"), "nested/y.ts");
});
