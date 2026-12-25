import type { BrowserVerificationReceipt } from "@orvlet/shared";
import type { ToolCallBlockRenderContext as BaseToolCallBlockRenderContext } from "@/ToolCallBlocks/fileSummaryTypes.js";

export type ToolCallBlockRenderContext = BaseToolCallBlockRenderContext & {
  /** Source-validated capabilities; never used as display text. */
  browserVerificationActionReceipts?: readonly BrowserVerificationReceipt[];
};

export type {
  EditKindLabelId,
  EditKindSource,
  EditOperationKind,
  RawToolCallFileSummary,
  WorkflowDraftPosition,
  WorkflowRunCardSummary,
} from "@/ToolCallBlocks/fileSummaryTypes.js";
export { readRawToolCallFileSummaries } from "@/ToolCallBlocks/fileSummaries.js";
export {
  getEditKindLabelMessageId,
  renderDiffCount,
  renderFileChip,
  renderFilePath,
  renderJoinedFileChips,
} from "@/ToolCallBlocks/renderers.js";
