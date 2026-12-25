/**
 * Task bundle export (specs/task-bundles.md): conversation rows → a redacted, versioned bundle.
 * The same entry selection as the JSON export (specs/conversation-export.md), plus the
 * file-change metadata of edit tools and the task's informational settings.
 */
import type { IOrvletAgentService, OrvletAgentSessionTarget } from "@orvlet/services";
import type { ConversationExportFormat } from "./conversationExport.js";
import type { ConversationProjectionStore } from "@/v4/conversationProjectionStore.js";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import {
  buildTaskBundle,
  serializeTaskBundle,
  taskBundleTranscriptDiffHash,
  type TaskBundle,
  type TaskBundleSettings,
} from "@orvlet/shared/task-bundle";
import { collectTaskBundleEntries } from "@orvlet/shared/task-bundle";
export { collectTaskBundleEntries } from "@orvlet/shared/task-bundle";

export interface TaskBundleExportInput {
  title: string;
  exportedAt: Date;
  settings?: TaskBundleSettings;
  workspaceRoot?: string;
}

export function buildTaskBundleFromRows(
  rows: readonly ConversationRow[],
  input: TaskBundleExportInput,
): { bundle: TaskBundle; text: string } {
  const bundle = buildTaskBundle({
    title: input.title,
    exportedAt: input.exportedAt,
    entries: collectTaskBundleEntries(rows),
    ...(input.settings ? { settings: input.settings } : {}),
    ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
  });
  return { bundle, text: serializeTaskBundle(bundle) };
}

/** The hook retains owner state; its current-owner predicate fences both asynchronous steps. */
export async function buildSignedTaskBundleFromRows(
  rows: readonly ConversationRow[],
  input: TaskBundleExportInput &
    Omit<OrvletAgentSessionTarget, "sessionId"> & {
      sessionId: string | null;
      service: Pick<IOrvletAgentService, "signTaskBundleReceipt"> | undefined;
      isCurrent: () => boolean;
    },
): Promise<string | null> {
  const { service, isCurrent, sessionId, workspacePath, workspaceIdentity, remoteSessionId } =
    input;
  if (!service || !sessionId) throw new Error("The owning task signer is unavailable");
  const target = { sessionId, workspacePath, workspaceIdentity, remoteSessionId };
  const { bundle } = buildTaskBundleFromRows(rows, input);
  const transcriptDiffHash = await taskBundleTranscriptDiffHash(bundle);
  if (!isCurrent()) return null;
  const receipt = await service.signTaskBundleReceipt({ ...target, transcriptDiffHash });
  if (!isCurrent()) return null;
  if (receipt.transcriptDiffHash !== transcriptDiffHash)
    throw new Error("The signed task export does not match the preview");
  return serializeTaskBundle({ ...bundle, receipt });
}

export type ExportFormat = ConversationExportFormat | "otlp-json";

export interface BuiltExportPreview {
  text: string;
  fileName: string;
  redactions: number;
  coverageText?: string;
  format: ExportFormat;
  includeDiffs: boolean;
  ownerKey: string;
  ownerStore: ConversationProjectionStore | null;
  ownerSigner: IOrvletAgentService | undefined;
}
