// Failed attachment actions (specs/conversation-actions.md "Failed attachments").

export interface AttachmentUploadStateLike {
  id: string;
  filename: string;
  uploadStatus: string;
}

export interface FailedAttachmentActions {
  failedIds: string[];
  failedNames: string[];
  /** Send without files is possible once every other attachment finished uploading. */
  canSendWithoutFailed: boolean;
}

export function resolveFailedAttachmentActions(
  attachments: readonly AttachmentUploadStateLike[],
): FailedAttachmentActions {
  const failed = attachments.filter((item) => item.uploadStatus === "failed");
  const othersReady = attachments
    .filter((item) => item.uploadStatus !== "failed")
    .every((item) => item.uploadStatus === "ready");
  return {
    failedIds: failed.map((item) => item.id),
    failedNames: failed.map((item) => item.filename),
    canSendWithoutFailed: failed.length > 0 && othersReady,
  };
}
