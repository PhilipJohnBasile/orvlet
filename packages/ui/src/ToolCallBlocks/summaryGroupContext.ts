import { createContext } from "react";

export interface SummaryGroupBoundaryContextValue {
  taskRunning: boolean;
  tailRowId?: number;
}

/**
 * Leaf context module kept separate from component HMR boundaries so ToolSummaryRow,
 * Reasoning, and ConsecutiveSummaryGroup always share identical context instances.
 */
export const SummaryIconOnlyContext = createContext(false);
export const SummaryPreviewContext = createContext(false);
export const SummaryGroupBoundaryContext = createContext<SummaryGroupBoundaryContextValue>({
  taskRunning: false,
});
