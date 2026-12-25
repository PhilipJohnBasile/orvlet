import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { GitWorktreeReadiness } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import {
  WorktreeSetupStatus,
  WorktreeSetupStatusView,
} from "../src/git-action-menu/WorktreeSetupStatus.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";
import { isWorkspaceReadOnly, type TabStore } from "../src/store/tabStore.js";
import { TabStoreProvider, useTabStoreApi } from "../src/store/TabStoreProvider.js";

const path = "/fixture/worktrees/1234567890abcdef/task";
const state = (
  phase: GitWorktreeReadiness["phase"],
  reason: GitWorktreeReadiness["reason"],
): GitWorktreeReadiness => ({
  version: 1,
  generation: "fixture-generation",
  ownerId: "fixture-owner",
  updatedAt: "2026-10-03T00:00:00.000Z",
  phase,
  reason,
});
const click = async (container: HTMLElement, text: string) => {
  const button = [...container.querySelectorAll("button")].find(
    (element) => element.textContent === text,
  );
  assert.ok(button, `rendered ${text} control`);
  await act(async () => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};

test("rendered readiness explains held input, hides mutation controls in read-only tasks, and clears at Ready", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  let retried = 0;
  const render = (readiness: GitWorktreeReadiness, readOnly = false) => (
    <WorktreeSetupStatusView
      readiness={readiness}
      error={null}
      pending={false}
      readOnly={readOnly}
      onRetry={() => {
        retried++;
      }}
      onRepair={() => {
        throw new Error("unexpected repair");
      }}
      onRefresh={() => {}}
    />
  );
  try {
    await act(async () => root.render(render(state("blocked", "copy-failed"))));
    assert.match(container.textContent!, /Required worktree files were not copied/u);
    assert.match(container.textContent!, /task queue to edit or remove submitted input/u);
    await click(container, "Retry setup");
    assert.equal(retried, 1);
    await act(async () => root.render(render(state("blocked", "setup-failed"), true)));
    assert.equal(
      [...container.querySelectorAll("button")].some(
        (button) => button.textContent === "Retry setup",
      ),
      false,
    );
    assert.match(container.textContent!, /still held/u);
    await act(async () => root.render(render(state("ready", "complete"))));
    assert.equal(container.textContent, "");
  } finally {
    await act(async () => root.unmount());
  }
});

test("the hook sends the displayed generation through Git service and resumes only on Ready", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  let readiness = state("blocked", "setup-failed");
  const retries: unknown[] = [];
  let ready = 0;
  const services = {
    gitService: {
      getWorktreeReadiness: async () => readiness,
      retryWorktreeSetup: async (request: unknown) => {
        retries.push(request);
        readiness = state("ready", "complete");
        return readiness;
      },
    },
  } as unknown as IServiceAccessor;
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={services}>
          <WorktreeSetupStatus
            workspacePath={path}
            onReady={() => {
              ready++;
            }}
          />
        </ServiceProvider>,
      ),
    );
    assert.match(container.textContent!, /setup failed/u);
    assert.equal(ready, 0);
    await click(container, "Retry setup");
    assert.deepEqual(retries, [{ workspacePath: path, expectedGeneration: "fixture-generation" }]);
    assert.equal(ready, 1);
    assert.equal(container.textContent, "");
  } finally {
    await act(async () => root.unmount());
  }
});

test("repair uses the normal confirmation and preserves workspace identity; remote and stale reads do not resume", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  let resolveRead!: (value: GitWorktreeReadiness) => void;
  let readCount = 0;
  let readiness = state("missing-checkout", "checkout-missing");
  const repairs: unknown[] = [];
  let ready = 0;
  const services = {
    gitService: {
      getWorktreeReadiness: async () => {
        readCount++;
        return readiness;
      },
      repairWorktreeCheckout: async (request: unknown) => {
        repairs.push(request);
        readiness = state("ready", "complete");
        return readiness;
      },
    },
  } as unknown as IServiceAccessor;
  const render = (identity?: string, service = services) => (
    <ServiceProvider services={service}>
      <WorktreeSetupStatus
        workspacePath={path}
        workspaceIdentity={identity}
        onReady={() => {
          ready++;
        }}
      />
    </ServiceProvider>
  );
  try {
    await act(async () => root.render(render()));
    await click(container, "Repair checkout");
    assert.equal(repairs.length, 0, "repair waits for explicit confirmation");
    const store = useConfirmDialogStore.getState();
    assert.match(JSON.stringify(store), /committed files/u);
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
    assert.deepEqual(repairs, [
      {
        workspacePath: path,
        expectedGeneration: "fixture-generation",
        confirmCommittedFilesOnly: true,
      },
    ]);
    assert.equal(ready, 1);
    const delayed = {
      gitService: {
        getWorktreeReadiness: () =>
          new Promise<GitWorktreeReadiness>((resolve) => {
            resolveRead = resolve;
          }),
      },
    } as unknown as IServiceAccessor;
    await act(async () => root.render(render(undefined, delayed)));
    await act(async () => root.render(render("remote:ssh:fixture:/same/path", delayed)));
    await act(async () => resolveRead(state("ready", "complete")));
    assert.equal(container.textContent, "");
    assert.equal(ready, 1, "a stale local response cannot resume the remote task");
    const readsBefore = readCount;
    await act(async () => root.render(render("remote:ssh:fixture:/same/path")));
    assert.equal(
      readCount,
      readsBefore,
      "remote identity does not adopt path-matched local metadata",
    );
  } finally {
    useConfirmDialogStore.getState().settleConfirmation(false);
    await act(async () => root.unmount());
  }
});

test("a missing checkout offers Repair in its read-only workspace and makes the workspace available again", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  let readiness = state("missing-checkout", "checkout-missing");
  const services = {
    gitService: {
      getWorktreeReadiness: async () => readiness,
      repairWorktreeCheckout: async () => {
        readiness = state("ready", "complete");
        return readiness;
      },
    },
  } as unknown as IServiceAccessor;
  let tabs: TabStore | undefined;
  const CaptureTabs = () => {
    tabs = useTabStoreApi();
    return null;
  };
  try {
    await act(async () =>
      root.render(
        <TabStoreProvider>
          <CaptureTabs />
          <ServiceProvider services={services}>
            <WorktreeSetupStatus workspacePath={path} readOnly />
          </ServiceProvider>
        </TabStoreProvider>,
      ),
    );
    // The relaunched app restores the folderless worktree as an unavailable (read-only) workspace.
    await act(async () =>
      tabs!.getState().restoreTabs([{ workspacePath: path, availability: "unavailable-local-directory" }], 0),
    );
    assert.equal(isWorkspaceReadOnly(tabs!.getState(), path), true);
    assert.equal(
      [...container.querySelectorAll("button")].some((button) => button.textContent === "Retry setup"),
      false,
      "other mutations stay hidden while read-only",
    );
    await click(container, "Repair checkout");
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
    assert.equal(isWorkspaceReadOnly(tabs!.getState(), path), false, "the repaired folder's tab is available");
    assert.equal(container.textContent, "");
  } finally {
    useConfirmDialogStore.getState().settleConfirmation(false);
    await act(async () => root.unmount());
  }
});
