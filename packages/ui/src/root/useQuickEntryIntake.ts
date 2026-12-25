// Quick Entry in a main window (specs/desktop-windows.md, section 3): report this window's active
// project as the Quick Entry target, and start each text Main queued for this window as a new task
// in that project (New Task with the text as the draft, sent once the composer is ready).
import { useEffect, useRef } from "react";
import type { IPlatformService, PendingQuickEntry, QuickEntryTarget } from "@orvlet/shared";
import type { CreateTaskRequest } from "@/app-shell/types.js";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import { logger } from "@/logger.js";
import type { WindowTabState } from "@/store/tabStore.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import {
  pushQuickEntryConversationRequest,
  type QuickEntryConversationRequest,
  type QuickEntryWorkspaceScope,
} from "@/quick-entry/quickEntryConversationRequests.js";

function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/** The target a main window reports: its active project; none for the "No project" workspace. Pure. */
export function resolveQuickEntryTarget(
  activeTab: WindowTabState | null | undefined,
): QuickEntryTarget | null {
  if (!activeTab || !isWorkspaceTab(activeTab) || activeTab.workspacePurpose === "conversation") {
    return null;
  }
  const workspaceIdentity = activeTab.workspaceIdentity?.trim();
  const label = basename(activeTab.workspacePath).slice(0, 200);
  if (!label) return null;
  return {
    workspacePath: activeTab.workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    label,
  };
}

/**
 * The New Task request of a queued entry. A target that is no longer open in this window falls
 * back to the active project (a remote workspace is never reopened from here). Pure.
 */
export function buildQuickEntryTaskRequest(
  entry: PendingQuickEntry,
  openTabs: readonly WindowTabState[],
): CreateTaskRequest {
  const target = entry.target;
  const targetKey = target ? target.workspaceIdentity?.trim() || target.workspacePath : null;
  const targetOpen =
    targetKey !== null &&
    openTabs.some(
      (tab) =>
        isWorkspaceTab(tab) && (tab.workspaceIdentity?.trim() || tab.workspacePath) === targetKey,
    );
  return {
    initialPrompt: entry.text,
    submitInitialPrompt: true,
    ...(target && targetOpen
      ? {
          targetWorkspace: {
            workspacePath: target.workspacePath,
            ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          },
        }
      : {}),
  };
}

/**
 * A panel conversation request for an entry (specs/desktop-windows.md, section 3), or null for an
 * entry that starts in the main window. `ask` starts in the target when it is open here, else in the
 * active workspace (the "No project" workspace included), else wherever the host finds one. Pure.
 */
export function quickEntryConversationRequest(
  entry: PendingQuickEntry,
  openTabs: readonly WindowTabState[],
  activeTab: WindowTabState | null | undefined,
): QuickEntryConversationRequest | null {
  if (!entry.conversationId) return null;
  if (entry.kind === "end") return { kind: "end", requestId: entry.id, conversationId: entry.conversationId };
  if (entry.kind === "send") {
    return entry.taskId
      ? { kind: "send", requestId: entry.id, conversationId: entry.conversationId, taskId: entry.taskId, text: entry.text }
      : null;
  }
  if (entry.kind !== "ask") return null;
  const request = buildQuickEntryTaskRequest(entry, openTabs);
  const target = typeof request === "object" && "targetWorkspace" in request ? request.targetWorkspace : undefined;
  const active = activeTab && isWorkspaceTab(activeTab) ? activeTab : undefined;
  const workspace: QuickEntryWorkspaceScope | null = target
    ? target
    : active
      ? { workspacePath: active.workspacePath, ...(active.workspaceIdentity?.trim() ? { workspaceIdentity: active.workspaceIdentity } : {}) }
      : null;
  return {
    kind: "ask",
    requestId: entry.id,
    conversationId: entry.conversationId,
    text: entry.text,
    workspace,
    ...(entry.preset ? { preset: entry.preset } : {}),
    ...(entry.image ? { image: entry.image } : {}),
  };
}

export function useQuickEntryIntake(input: {
  platform: IPlatformService;
  enabled: boolean;
  activeTab: WindowTabState | null;
  tabs: readonly WindowTabState[];
  startNewTask: (source: string, request: CreateTaskRequest) => void;
}): void {
  const { platform, enabled, activeTab } = input;
  const active = enabled && !isTaskWindow();

  const target = active ? resolveQuickEntryTarget(activeTab) : null;
  const targetKey = target ? JSON.stringify(target) : "";
  useEffect(() => {
    if (!active) return;
    platform.syncQuickEntryTarget?.(targetKey ? (JSON.parse(targetKey) as QuickEntryTarget) : null);
  }, [active, platform, targetKey]);

  const latestRef = useRef(input);
  latestRef.current = input;
  useEffect(() => {
    if (!active || !platform.takeQuickEntries) return;
    let disposed = false;
    const take = () => {
      void platform
        .takeQuickEntries?.()
        .then((entries) => {
          if (disposed) return;
          for (const entry of entries) {
            const { tabs, startNewTask, activeTab } = latestRef.current;
            // A panel conversation (ask, follow-up, end) is carried out without leaving the open task.
            if (entry.kind === "ask" || entry.kind === "send" || entry.kind === "end") {
              const request = quickEntryConversationRequest(entry, tabs, activeTab);
              if (request) pushQuickEntryConversationRequest(request);
              continue;
            }
            startNewTask("quick-entry", buildQuickEntryTaskRequest(entry, tabs));
          }
        })
        .catch((error: unknown) => logger.warn("[quick-entry] taking queued entries failed", error));
    };
    take();
    const dispose = platform.onQuickEntryAvailable?.(take);
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [active, platform]);
}
