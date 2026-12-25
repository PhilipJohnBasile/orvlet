// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3142: files attached to a custom answer of an agent question. Pure helpers: the answer text
// the agent receives names each stored file path, and a submit is blocked while an upload runs or a
// failed file still needs an explicit remove/retry.
import type { ElicitationAnswerAttachment } from "@/store/orvletSessionStoreTypes.js";

/** The same ceiling as the message composer. */
export const MAX_ELICITATION_ATTACHMENTS = 100;

export function readyElicitationAttachments(attachments: readonly ElicitationAnswerAttachment[] | undefined): ElicitationAnswerAttachment[] {
  return (attachments ?? []).filter((item) => item.state === "ready" && item.localPath);
}

/** The answer text with one line per stored file; unchanged when nothing is attached. */
export function appendAttachmentPaths(answer: string, attachments: readonly ElicitationAnswerAttachment[] | undefined): string {
  const ready = readyElicitationAttachments(attachments);
  if (ready.length === 0) return answer;
  const lines = ready.map((item) => `- ${item.localPath}`);
  return `${answer.trim() ? `${answer.trim()}\n\n` : ""}Attached files:\n${lines.join("\n")}`;
}

function hasUploadingElicitationAttachments(drafts: Record<string, { attachments?: readonly ElicitationAnswerAttachment[] }>): boolean {
  return Object.values(drafts).some((draft) => (draft.attachments ?? []).some((item) => item.state === "uploading"));
}

/**
 * Why a submit cannot run yet. Uploading wins so the user is not asked to remove a file that is
 * still becoming ready; once uploads settle a failed file must be removed or retried, never dropped
 * silently from the answer.
 */
export function elicitationAttachmentSubmitBlocker(
  drafts: Record<string, { attachments?: readonly ElicitationAnswerAttachment[] }>,
): "uploading" | "failed" | null {
  if (hasUploadingElicitationAttachments(drafts)) return "uploading";
  const failed = Object.values(drafts).some((draft) =>
    (draft.attachments ?? []).some((item) => item.state === "failed"),
  );
  return failed ? "failed" : null;
}

export async function fileToBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}
