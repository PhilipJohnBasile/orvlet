import { createContext, useContext, type ReactNode } from "react";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";

export interface TaskRowsValue {
  /** The rows the conversation has loaded, oldest first. */
  rows: readonly ConversationRow[];
  /** True while earlier rows exist but are not loaded, so a source may be missing from `rows`. */
  olderHistoryUnloaded: boolean;
}

/** The loaded rows of the task, so an answer can find the tool results it rests on (specs/number-trace.md). */
const TaskRowsContext = createContext<TaskRowsValue | null>(null);

export function TaskRowsProvider({
  rows,
  olderHistoryUnloaded = false,
  children,
}: {
  rows: readonly ConversationRow[];
  olderHistoryUnloaded?: boolean;
  children: ReactNode;
}) {
  return <TaskRowsContext.Provider value={{ rows, olderHistoryUnloaded }}>{children}</TaskRowsContext.Provider>;
}

export function useTaskRows(): TaskRowsValue | null {
  return useContext(TaskRowsContext);
}
