// The window relays through the workspace Host's existing byte-transfer port before remote hold.
import type { IPromptAttachmentTransferService } from "@orvlet/services/prompt-attachment-transfer/promptAttachmentTransfer";
import type { CollabInboxStagedFile, CollabInboxTaskScope, CollabInboxUpload } from "@orvlet/shared/collab-inbox";

export async function stageCollabInboxUpload(
  upload: CollabInboxUpload,
  task: CollabInboxTaskScope,
  transfer: IPromptAttachmentTransferService | undefined,
  signal?: AbortSignal,
): Promise<{ files: CollabInboxStagedFile[]; cleanup(): Promise<void> }> {
  signal?.throwIfAborted();
  if (upload.files.length === 0) return { files: [], cleanup: async () => {} };
  if (!transfer) {
    if (task.remoteSessionId || task.workspaceIdentity?.startsWith("remote:")) throw new Error("The remote Host cannot transfer these files.");
    return { files: upload.files, cleanup: async () => {} };
  }
  const operations: string[] = [];
  const abort = () => { for (const id of operations) void transfer.cancel(id).catch(() => undefined); };
  signal?.addEventListener("abort", abort, { once: true });
  const cleanup = async () => {
    signal?.removeEventListener("abort", abort);
    await Promise.all(operations.map((id) => transfer.cleanup(id)));
  };
  try {
    const files: CollabInboxStagedFile[] = [];
    for (const file of upload.files) {
      signal?.throwIfAborted();
      const operationId = JSON.stringify([task.workspaceIdentity?.trim() || task.workspacePath, task.remoteSessionId ?? "", task.taskId, upload.sessionId, upload.requestId, file.fileId]);
      operations.push(operationId);
      const staged = await transfer.stage({
        operationId, sessionId: task.taskId, workspacePath: task.workspacePath,
        workspaceIdentity: task.workspaceIdentity, remoteSessionId: task.remoteSessionId,
        localPath: file.path, fileName: file.name, mime: file.mediaType, sizeBytes: file.bytes,
      });
      signal?.throwIfAborted();
      if (staged.bytes !== file.bytes || !staged.ref) throw new Error("The transferred file changed.");
      files.push({ ...file, path: staged.ref });
    }
    return { files, cleanup };
  } catch (error) { await cleanup(); throw error; }
}
