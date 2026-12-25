// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/**
 * Restart recovery of supervised browser tabs (specs/browser-use.md, "Attention supervision
 * (row 1531)"). Main writes a tab recovery record only for agent tabs of local task sessions the
 * Local Host owner reports as enrolled, never for a task with a temporary signed-out session, and
 * drops a session's records when its supervision ends. Main learns enrollment only from the
 * owner's state reports and uses it for nothing but this persistence filter: it is not attention
 * and never authorizes anything.
 */
import type { BrowserAttentionSupervisionState } from "@orvlet/shared";
import { BrowserTabRecoveryStore, type BrowserTabShellRecord } from "./browserTabRecoveryStore.js";

export const SUPERVISED_TAB_RECOVERY_FILE = "browser-tab-recovery.json";

interface SessionScope {
  remoteSessionId?: string;
  sessionId: string;
}

type RecoveryStorePort = Pick<
  BrowserTabRecoveryStore,
  | "upsert"
  | "upsertPageState"
  | "getPageState"
  | "removePageState"
  | "remove"
  | "listShells"
  | "whenIdle"
  | "readSnapshot"
  | "removeShellsWhere"
  | "clear"
>;

export interface SupervisedTabRecovery {
  /** The recovery store the guest manager reads and writes; opened on first use. */
  recoveryStore: RecoveryStorePort;
  /** The guest manager's persistence filter. */
  shouldPersistForRecovery(tab: {
    origin: "agent" | "user";
    owner: { remoteSessionId?: string; sessionId: string };
  }): boolean;
  /**
   * One state report of the owner. Returns "enrolled" when a local session became supervised
   * (its live agent tabs should be recorded now) and "unenrolled" when it stopped (its records
   * were dropped).
   */
  noteState(state: BrowserAttentionSupervisionState): Promise<"enrolled" | "unenrolled" | undefined>;
  /** The user's explicit Stop supervising: the session's records are dropped. */
  forget(scope: SessionScope): Promise<void>;
  /**
   * Local tasks were archived or deleted (the Local Host's task release): their records are
   * dropped. Remote sessions never have records, so only local records match.
   */
  forgetTasks(taskIds: readonly string[]): Promise<void>;
  /** Clear all browser data: every record goes; live supervised tabs are recorded again only when they next change. */
  clearAll(): Promise<void>;
}

function keyOf(scope: SessionScope): string {
  return JSON.stringify([scope.remoteSessionId ?? "", scope.sessionId]);
}

export function createSupervisedTabRecovery(deps: {
  /** The record file; resolved on first use, after Electron's user data path is final. */
  filePath: () => string;
  /** Whether the task currently has a temporary signed-out session (never recorded). */
  isTemporaryTask: (sessionId: string) => boolean;
  warn: (message: string, error?: unknown) => void;
  /** Tests inject a store. */
  store?: RecoveryStorePort;
}): SupervisedTabRecovery {
  const supervised = new Set<string>();
  let opened: RecoveryStorePort | undefined = deps.store;
  const store = (): RecoveryStorePort => {
    opened ??= new BrowserTabRecoveryStore(deps.filePath(), { onWarning: (message) => deps.warn(message) });
    return opened;
  };
  const recoveryStore: RecoveryStorePort = {
    upsert: (record) => store().upsert(record),
    upsertPageState: (record) => store().upsertPageState(record),
    getPageState: (tabId) => store().getPageState(tabId),
    removePageState: (tabId) => store().removePageState(tabId),
    remove: (tabId) => store().remove(tabId),
    listShells: (scope) => store().listShells(scope),
    whenIdle: () => (opened ? opened.whenIdle() : Promise.resolve()),
    readSnapshot: () => store().readSnapshot(),
    removeShellsWhere: (predicate) => store().removeShellsWhere(predicate),
    clear: () => store().clear(),
  };

  const forget = async (scope: SessionScope): Promise<void> => {
    supervised.delete(keyOf(scope));
    try {
      const target = store();
      const shells: BrowserTabShellRecord[] = (await target.readSnapshot()).shells;
      for (const record of shells) {
        if (keyOf(record) === keyOf(scope)) await target.remove(record.tabId);
      }
    } catch (error) {
      deps.warn("[browser-attention] supervised tab recovery removal failed", error);
    }
  };

  return {
    recoveryStore,
    shouldPersistForRecovery(tab): boolean {
      if (tab.origin !== "agent" || tab.owner.remoteSessionId) return false;
      if (!supervised.has(keyOf(tab.owner))) return false;
      return !deps.isTemporaryTask(tab.owner.sessionId);
    },
    async noteState(state): Promise<"enrolled" | "unenrolled" | undefined> {
      // Remote sessions have no trusted attention and are never supervised here.
      if (state.remoteSessionId) return undefined;
      const key = keyOf(state);
      if (state.enrolled && !supervised.has(key)) {
        supervised.add(key);
        return "enrolled";
      }
      if (!state.enrolled && supervised.has(key)) {
        await forget(state);
        return "unenrolled";
      }
      return undefined;
    },
    forget,
    async forgetTasks(taskIds): Promise<void> {
      const ids = new Set(taskIds);
      if (ids.size === 0) return;
      for (const id of ids) supervised.delete(keyOf({ sessionId: id }));
      try {
        await store().removeShellsWhere(
          (record) => !record.remoteSessionId && ids.has(record.sessionId),
        );
      } catch (error) {
        deps.warn("[browser-attention] supervised tab recovery removal for released tasks failed", error);
      }
    },
    async clearAll(): Promise<void> {
      await store().clear();
    },
  };
}

let current: SupervisedTabRecovery | null = null;

/** Main registers its single instance at startup; the clear and task-release paths read it. */
export function setSupervisedTabRecovery(recovery: SupervisedTabRecovery | null): void {
  current = recovery;
}

export function getSupervisedTabRecovery(): SupervisedTabRecovery | null {
  return current;
}
