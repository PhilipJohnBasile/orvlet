// Renderer hooks of the Run and Debug workbench (specs/debug-workbench.md, specs/test-explorer.md).
// The Local Host owns every breakpoint, session and test run; these hooks render its snapshots
// (validated again here) and send commands. They keep no second copy of that state.
import { useEffect, useMemo, useState } from "react";
import type { IDebugWorkbenchService, ITestExplorerService, IWorkspaceTaskService } from "@orvlet/services";
import {
  debugWorkbenchSnapshotSchema,
  debugWorkspaceKey,
  testExplorerSnapshotSchema,
  workspaceTasksSnapshotSchema,
  type WorkspaceTasksSnapshot,
  type DebugWorkbenchSnapshot,
  type DebugWorkspace,
  type TestExplorerSnapshot,
} from "@orvlet/shared/debug-workbench";
import { logger } from "@/logger.js";

export interface RunDebugTarget {
  workspacePath: string;
  workspaceIdentity?: string | null;
}

export function toDebugWorkspace(target: RunDebugTarget): DebugWorkspace {
  const identity = target.workspaceIdentity?.trim();
  return { workspacePath: target.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) };
}

/** Latest validated snapshot of one workspace key; invalid events are dropped, never applied. */
function useHostSnapshot<T>(
  subscribe: ((key: string) => (listener: (value: unknown) => void) => { dispose(): void }) | null,
  key: string,
  parse: (value: unknown) => { success: true; data: T } | { success: false },
  what: string,
): T | null {
  const [snapshot, setSnapshot] = useState<{ key: string; value: T } | null>(null);
  useEffect(() => {
    if (!subscribe) return;
    let active = true;
    const subscription = subscribe(key)((value) => {
      if (!active) return;
      const parsed = parse(value);
      if (!parsed.success) {
        logger.warn(`[RunDebug] ignored an invalid ${what} event`);
        return;
      }
      setSnapshot({ key, value: parsed.data });
    });
    return () => {
      active = false;
      subscription.dispose();
    };
  }, [subscribe, key, parse, what]);
  return snapshot && snapshot.key === key ? snapshot.value : null;
}

const parseDebugSnapshot = (value: unknown) => debugWorkbenchSnapshotSchema.safeParse(value);
const parseTestSnapshot = (value: unknown) => testExplorerSnapshotSchema.safeParse(value);
const parseTaskSnapshot = (value: unknown) => workspaceTasksSnapshotSchema.safeParse(value);

export function useWorkspaceTasksSnapshot(service: IWorkspaceTaskService | null | undefined, target: RunDebugTarget | null): WorkspaceTasksSnapshot | null {
  const key = target ? debugWorkspaceKey(toDebugWorkspace(target)) : "";
  const subscribe = useMemo(
    () => (service && key ? (workspaceKey: string) => service.onDynamicState(workspaceKey) as (listener: (value: unknown) => void) => { dispose(): void } : null),
    [service, key],
  );
  return useHostSnapshot(subscribe, key, parseTaskSnapshot, "workspace tasks");
}

export function useDebugWorkbenchSnapshot(service: IDebugWorkbenchService | null | undefined, target: RunDebugTarget | null): DebugWorkbenchSnapshot | null {
  const key = target ? debugWorkspaceKey(toDebugWorkspace(target)) : "";
  const subscribe = useMemo(
    () => (service && key ? (workspaceKey: string) => service.onDynamicState(workspaceKey) as (listener: (value: unknown) => void) => { dispose(): void } : null),
    [service, key],
  );
  return useHostSnapshot(subscribe, key, parseDebugSnapshot, "debug workbench");
}

export function useTestExplorerSnapshot(service: ITestExplorerService | null | undefined, target: RunDebugTarget | null): TestExplorerSnapshot | null {
  const key = target ? debugWorkspaceKey(toDebugWorkspace(target)) : "";
  const subscribe = useMemo(
    () => (service && key ? (workspaceKey: string) => service.onDynamicState(workspaceKey) as (listener: (value: unknown) => void) => { dispose(): void } : null),
    [service, key],
  );
  return useHostSnapshot(subscribe, key, parseTestSnapshot, "test explorer");
}

/** The editor's view of one file: its breakpoints and the line where the program is paused. */
export function selectFileDebugMarks(snapshot: DebugWorkbenchSnapshot | null, path: string) {
  if (!snapshot) return { breakpoints: [], executionLine: null };
  const breakpoints = snapshot.breakpoints
    .filter((breakpoint) => breakpoint.path === path)
    .map((breakpoint) => ({
      line: breakpoint.line,
      ...(breakpoint.verified !== undefined ? { verified: breakpoint.verified } : {}),
      ...(breakpoint.condition ? { condition: breakpoint.condition } : {}),
      ...(breakpoint.message ? { message: breakpoint.message } : {}),
    }));
  const top = snapshot.session?.state === "stopped" ? snapshot.session.frames[0] : undefined;
  return { breakpoints, executionLine: top?.path === path ? top.line : null };
}
