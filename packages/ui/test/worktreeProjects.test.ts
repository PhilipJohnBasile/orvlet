import assert from "node:assert/strict";
import test from "node:test";
import type { EnvironmentRunSnapshot, GitWorktreeListResult } from "@orvlet/shared";
import {
  arrangeProjectTabsWithWorktrees,
  describeWorktreeCleanupOutcome,
  describeWorktreeFolderTrustOutcome,
  describeWorktreeRemoval,
  describeWorktreeSetupFinished,
  describeWorktreeSetupOutcome,
  formatWorktreeProjectLabel,
  isWorktreeProjectCandidate,
  resolveWorktreeProjectInfo,
  resolveWorktreeProjectLabel,
  selectTabsClosedByWorktreeRemoval,
  type WorktreeProjectInfo,
  type WorktreeProjectTabLike,
} from "../src/git-action-menu/worktreeProjectModel.js";
import { useWorktreeProjectStore } from "../src/git-action-menu/worktreeProjectStore.js";

const PARENT = "/Users/dev/src/Orvlet";
const WORKTREE = "/Users/dev/.orvlet/worktrees/0123456789abcdef/demo-feature-1";
const OTHER_WORKTREE = "/Users/dev/.orvlet/worktrees/0123456789abcdef/other-2";

function tab(id: string, workspacePath: string, extra: Partial<WorktreeProjectTabLike> = {}): WorktreeProjectTabLike {
  const segments = workspacePath.split("/").filter(Boolean);
  return { id, workspacePath, label: segments.at(-1) ?? workspacePath, ...extra };
}

const info = (worktreePath: string, branch: string, parent = PARENT): WorktreeProjectInfo => ({
  worktreePath,
  branch,
  parentWorkspacePath: parent,
  parentProjectIdentity: parent,
});

test("worktree projects are named by parent project and branch", () => {
  assert.equal(formatWorktreeProjectLabel("Orvlet", "orvlet/demo-feature"), "Orvlet · orvlet/demo-feature");
  const arranged = arrangeProjectTabsWithWorktrees([tab("p", PARENT), tab("w", WORKTREE)], {
    [WORKTREE]: info(WORKTREE, "orvlet/demo-feature"),
  });
  assert.equal(arranged[1]?.worktree?.label, "Orvlet · orvlet/demo-feature");
  // The parent's own sidebar label is used when it is open (for example a renamed label).
  const renamed = arrangeProjectTabsWithWorktrees([tab("p", PARENT, { label: "Main app" }), tab("w", WORKTREE)], {
    [WORKTREE]: info(WORKTREE, "orvlet/demo-feature"),
  });
  assert.equal(renamed[1]?.worktree?.label, "Main app · orvlet/demo-feature");
  // Without the parent open, the parent folder name is used and the entry is not nested.
  const orphan = arrangeProjectTabsWithWorktrees([tab("w", WORKTREE)], {
    [WORKTREE]: info(WORKTREE, "orvlet/demo-feature"),
  });
  assert.equal(orphan[0]?.worktree?.label, "Orvlet · orvlet/demo-feature");
  assert.equal(orphan[0]?.worktree?.nested, false);
});

test("worktree projects are grouped directly under their parent project", () => {
  const tabs = [
    tab("w1", WORKTREE),
    tab("a", "/Users/dev/src/alpha"),
    tab("p", PARENT),
    tab("b", "/Users/dev/src/beta"),
    tab("w2", OTHER_WORKTREE),
  ];
  const arranged = arrangeProjectTabsWithWorktrees(tabs, {
    [WORKTREE]: info(WORKTREE, "orvlet/demo-feature"),
    [OTHER_WORKTREE]: info(OTHER_WORKTREE, "orvlet/other"),
    [PARENT]: null,
  });
  assert.deepEqual(
    arranged.map((entry) => entry.tab.id),
    ["a", "p", "w1", "w2", "b"],
  );
  assert.deepEqual(
    arranged.map((entry) => entry.worktree?.nested ?? null),
    [null, null, true, true, null],
  );
});

test("grouping follows the identity rule and never adopts by matching paths", () => {
  // A remote project with the same path is not the parent of a local worktree.
  const remoteParent = tab("r", PARENT, { workspaceIdentity: "ssh://dev@host:22/Users/dev/src/Orvlet" });
  const arranged = arrangeProjectTabsWithWorktrees([remoteParent, tab("w", WORKTREE)], {
    [WORKTREE]: info(WORKTREE, "orvlet/demo-feature"),
  });
  assert.deepEqual(arranged.map((entry) => entry.tab.id), ["r", "w"]);
  assert.equal(arranged[1]?.worktree?.nested, false);
  // A remote tab at a worktree-shaped path is never treated as a worktree project.
  const remoteLookalike = tab("x", WORKTREE, { workspaceIdentity: "ssh://dev@host:22" + WORKTREE });
  const remoteArranged = arrangeProjectTabsWithWorktrees([remoteLookalike], {
    [WORKTREE]: info(WORKTREE, "orvlet/demo-feature"),
  });
  assert.equal(remoteArranged[0]?.worktree, null);
  assert.equal(isWorktreeProjectCandidate(remoteLookalike), false);
});

test("only managed-layout local paths are looked up, and the Host decides", () => {
  assert.equal(isWorktreeProjectCandidate(tab("w", WORKTREE)), true);
  assert.equal(isWorktreeProjectCandidate(tab("p", PARENT)), false);
  assert.equal(isWorktreeProjectCandidate(tab("q", "/tmp/worktrees/notahash/x")), false);
  // A worktree in a folder chosen in Settings → Git has the same `<repoHash>/<taskId>` shape.
  assert.equal(isWorktreeProjectCandidate(tab("c", "/Volumes/fast/wt/0123456789abcdef/task-9")), true);

  const list: GitWorktreeListResult = {
    repoRoot: WORKTREE,
    managedRoot: "/Users/dev/.orvlet/worktrees/0123456789abcdef",
    worktrees: [
      {
        path: PARENT, head: "a", branch: "main", isMain: true, isBare: false, isDetached: false,
        locked: false, prunable: false, isManaged: false, isCurrent: false, isDirty: null, metadata: null,
      },
      {
        path: WORKTREE, head: "b", branch: "orvlet/demo-feature", isMain: false, isBare: false,
        isDetached: false, locked: false, prunable: false, isManaged: true, isCurrent: true, isDirty: null,
        metadata: {
          version: 1, taskId: "demo-feature-1", worktreePath: WORKTREE, branch: "orvlet/demo-feature",
          baseRef: "HEAD", baseCommit: "a", parentRepoRoot: PARENT, parentWorkspacePath: PARENT,
          parentProjectIdentity: PARENT, createdAt: "2026-01-01T00:00:00.000Z", createdBy: "user",
        },
      },
    ],
  };
  assert.deepEqual(resolveWorktreeProjectInfo(list), info(WORKTREE, "orvlet/demo-feature"));
  const unmanaged = { ...list, worktrees: list.worktrees.map((entry) => ({ ...entry, metadata: null })) };
  assert.equal(resolveWorktreeProjectInfo(unmanaged), null);
});

test("removing a worktree closes only its own local sidebar entry", () => {
  const tabs = [
    tab("p", PARENT),
    tab("w", WORKTREE),
    tab("r", WORKTREE, { workspaceIdentity: "ssh://dev@host:22" + WORKTREE }),
  ];
  assert.deepEqual(
    selectTabsClosedByWorktreeRemoval(tabs, WORKTREE).map((entry) => entry.id),
    ["w"],
  );
  const store = useWorktreeProjectStore.getState();
  store.setInfo(WORKTREE, info(WORKTREE, "orvlet/demo-feature"));
  assert.ok(useWorktreeProjectStore.getState().infoByPath[WORKTREE]);
  useWorktreeProjectStore.getState().forget(WORKTREE);
  assert.equal(WORKTREE in useWorktreeProjectStore.getState().infoByPath, false);
});

test("the removal confirmation says what happens to the checkout, branch and tasks", () => {
  const text = describeWorktreeRemoval({ worktreePath: WORKTREE, branch: "orvlet/demo-feature", hasRunningTask: true });
  assert.match(text, /Deletes the checkout folder/);
  assert.match(text, /branch orvlet\/demo-feature is kept/);
  assert.match(text, /still running and will be stopped/);
  assert.match(text, /tasks are not deleted/);
  assert.match(text, /removed from the sidebar/);
});

test("setup and cleanup feedback", () => {
  const run = { runId: "run-1", status: "running" } as EnvironmentRunSnapshot;
  assert.deepEqual(describeWorktreeSetupOutcome({ status: "started", run }, "orvlet/x"), {
    message: "Running setup for orvlet/x…",
    variant: "default",
    runId: "run-1",
  });
  assert.equal(describeWorktreeSetupOutcome({ status: "not-configured" }, "orvlet/x"), null);
  assert.equal(describeWorktreeSetupOutcome(undefined, "orvlet/x"), null);
  assert.match(
    describeWorktreeSetupOutcome({ status: "untrusted", trust: "untrusted" }, "orvlet/x")?.message ?? "",
    /skipped because this project's environment is not enabled/,
  );
  assert.match(
    describeWorktreeSetupOutcome({ status: "invalid", issues: ["bad key"] }, "orvlet/x")?.message ?? "",
    /bad key/,
  );
  assert.equal(
    describeWorktreeSetupFinished({ runId: "run-1", status: "failed", exitCode: 2 }, "orvlet/x")?.message,
    "Setup failed for orvlet/x (exit code 2).",
  );
  assert.equal(describeWorktreeSetupFinished({ runId: "run-1", status: "running", exitCode: null }, "orvlet/x"), null);
  assert.equal(describeWorktreeCleanupOutcome({ status: "succeeded", message: "Cleanup finished." }), null);
  assert.deepEqual(describeWorktreeCleanupOutcome({ status: "failed", message: "Cleanup failed.", runId: "c" }), {
    message: "Cleanup failed.",
    variant: "warning",
    runId: "c",
  });
});

test("the composer workspace chip and menu name a worktree project by branch", () => {
  const info = {
    worktreePath: "/data/.orvlet/worktrees/0123456789abcdef/task-1",
    branch: "orvlet/demo-feature",
    parentWorkspacePath: "/src/Orvlet",
    parentProjectIdentity: "/src/Orvlet",
  };
  const infoByPath = { [info.worktreePath]: info };
  const openTabs = [{ workspacePath: "/src/Orvlet", label: "Orvlet" }];
  assert.equal(
    resolveWorktreeProjectLabel({ workspacePath: info.worktreePath }, infoByPath, openTabs),
    "Orvlet · orvlet/demo-feature",
  );
  // Parent not open: its folder name.
  assert.equal(
    resolveWorktreeProjectLabel({ workspacePath: info.worktreePath }, infoByPath, []),
    "Orvlet · orvlet/demo-feature",
  );
  // A remote identity at the same path is never renamed, and unknown checkouts keep their name.
  assert.equal(
    resolveWorktreeProjectLabel(
      { workspacePath: info.worktreePath, workspaceIdentity: "remote:ssh:box" },
      infoByPath,
      openTabs,
    ),
    null,
  );
  assert.equal(resolveWorktreeProjectLabel({ workspacePath: "/src/Other" }, infoByPath, openTabs), null);
});

test("only a failed folder trust inheritance is reported", () => {
  assert.equal(describeWorktreeFolderTrustOutcome(undefined, "orvlet/a"), null);
  assert.equal(describeWorktreeFolderTrustOutcome({ status: "inherited" }, "orvlet/a"), null);
  assert.equal(describeWorktreeFolderTrustOutcome({ status: "not-inherited" }, "orvlet/a"), null);
  const failed = describeWorktreeFolderTrustOutcome(
    { status: "error", message: "The folder trust file is not valid JSON." },
    "orvlet/a",
  );
  assert.equal(failed?.variant, "warning");
  assert.match(failed?.message ?? "", /orvlet\/a: The folder trust file is not valid JSON\. Orvlet will ask/);
});
