// Upload held owner-native bytes through the existing session-scoped V4 artifact protocol.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { OrvletPromptAttachment } from "@orvlet/shared";
import type { AttachmentRef } from "@orvlet/shared/orvlet-protocol-v4";
import type { IOrvletAgentService, OrvletAgentSessionTarget } from "../orvlet-agent/orvletAgent.js";

export async function uploadCollabInboxAttachmentRefs(
  agent: Pick<IOrvletAgentService, "attachmentBeginV4" | "attachmentChunkV4" | "attachmentCommitV4" | "attachmentAbortV4">,
  target: OrvletAgentSessionTarget,
  commandId: string,
  attachments: readonly OrvletPromptAttachment[],
): Promise<AttachmentRef[]> {
  const refs: AttachmentRef[] = [];
  for (const [index, file] of attachments.entries()) {
    if (!file.localPath) throw new Error("A held attachment has no owner-native file.");
    const bytes = await readFile(file.localPath);
    if ("sizeBytes" in file && file.sizeBytes !== undefined && bytes.length !== file.sizeBytes) throw new Error("A held attachment changed.");
    // Stable across explicit retries, including an ACK lost after commit or command admission.
    const uploadId = `collab-${createHash("sha256").update(`${commandId}:${index}`).digest("hex")}`;
    const common = { ...target, uploadId };
    const chunkBytes = 384 * 1024;
    const totalChunks = Math.ceil(bytes.length / chunkBytes);
    let began = false;
    try {
      const begin = await agent.attachmentBeginV4({ ...common, fileName: file.filename, mime: file.mimeType,
        totalBytes: bytes.length, totalChunks, checksum: `sha256:${createHash("sha256").update(bytes).digest("hex")}` });
      began = true;
      let ref: string;
      if (begin.state === "committed") ref = begin.ref;
      else {
        if (begin.nextChunkIndex > totalChunks) throw new Error("Invalid attachment upload progress.");
        for (let chunkIndex = begin.nextChunkIndex; chunkIndex < totalChunks; chunkIndex++) {
          const result = await agent.attachmentChunkV4({ ...common, chunkIndex,
            dataBase64: bytes.subarray(chunkIndex * chunkBytes, (chunkIndex + 1) * chunkBytes).toString("base64") });
          if (result.nextChunkIndex !== chunkIndex + 1) throw new Error("Invalid attachment upload progress.");
        }
        ref = (await agent.attachmentCommitV4(common)).ref;
      }
      refs.push({ ref, fileName: file.filename, mime: file.mimeType, bytes: bytes.length });
    } catch (error) {
      if (began) await agent.attachmentAbortV4(common).catch(() => undefined);
      throw error;
    }
  }
  return refs;
}
