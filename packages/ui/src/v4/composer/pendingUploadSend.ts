// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure state machine for non-blocking send while composer attachments upload
// (specs/composer-and-thread-ergonomics.md).

import type { ComposerAttachmentUploadStatus } from "@/store/composerAttachmentUploadStore.js";

export interface UploadAttachmentStatusLike {
  id: string;
  filename: string;
  uploadStatus?: ComposerAttachmentUploadStatus;
  status?: ComposerAttachmentUploadStatus;
  uploadError?: string;
  error?: string;
}

function resolveAttachmentUploadStatus(
  item: UploadAttachmentStatusLike,
): ComposerAttachmentUploadStatus {
  return item.uploadStatus ?? item.status ?? "ready";
}

function resolveAttachmentUploadError(item: UploadAttachmentStatusLike): string | undefined {
  return item.uploadError ?? item.error;
}

export interface PendingUploadSendRequest {
  outputSchema?: import("@orvlet/shared/run-output").JsonSchemaObject | null;
  stagedId: string;
  attachmentIds: readonly string[];
  heldQueueDisposition?: "clearQueueAndSend" | "keepQueueAndSend" | "resumeQueueAndSend";
  expectedHeldQueueItemIds?: readonly string[];
  requestedDelivery?: "startNow" | "queue" | "guide";
  stagedAt: number;
}

export type PendingUploadSendEvaluation =
  | { status: "waiting"; remainingCount: number; totalCount: number }
  | { status: "ready" }
  | { status: "failed"; message: string };

export function isAttachmentUploadingStatus(status: ComposerAttachmentUploadStatus): boolean {
  return (
    status === "queued" ||
    status === "waitingSession" ||
    status === "uploading" ||
    status === "committing"
  );
}

export function hasUploadingAttachments(attachments: readonly UploadAttachmentStatusLike[]): boolean {
  return attachments.some((item) => isAttachmentUploadingStatus(resolveAttachmentUploadStatus(item)));
}

export function hasFailedAttachments(attachments: readonly UploadAttachmentStatusLike[]): boolean {
  return attachments.some((item) => resolveAttachmentUploadStatus(item) === "failed");
}

export function evaluatePendingUploadSend(
  pending: PendingUploadSendRequest,
  attachments: readonly UploadAttachmentStatusLike[],
): PendingUploadSendEvaluation {
  const byId = new Map(attachments.map((item) => [item.id, item] as const));
  let remainingCount = 0;

  for (const id of pending.attachmentIds) {
    const item = byId.get(id);
    if (!item) {
      return {
        status: "failed",
        message: "Send cancelled because a staged attachment was removed before upload completed.",
      };
    }
    const status = resolveAttachmentUploadStatus(item);
    if (status === "failed") {
      const errorText = resolveAttachmentUploadError(item);
      return {
        status: "failed",
        message: errorText
          ? `Send cancelled: ${item.filename} failed to upload (${errorText}).`
          : `Send cancelled: ${item.filename} failed to upload.`,
      };
    }
    if (isAttachmentUploadingStatus(status)) {
      remainingCount += 1;
    }
  }

  if (remainingCount > 0) {
    return {
      status: "waiting",
      remainingCount,
      totalCount: pending.attachmentIds.length,
    };
  }
  return { status: "ready" };
}
