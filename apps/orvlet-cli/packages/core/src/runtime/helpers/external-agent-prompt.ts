import { isAbsolute } from "node:path";
import type { ExternalAgentPromptBlock } from "@orvlet/contracts";
import type { ResolvedTurnAttachment } from "../types.js";

// Keep this set in sync with the Host's DOCUMENT_SIDECAR_EXTENSIONS. The CLI also
// runs standalone, where a document may have no Host-created text sidecar.
function localDocumentPath(attachment: ResolvedTurnAttachment): string | undefined {
  const { source, metadata, contentBlock } = attachment;
  if (
    source?.type !== "file" || !isAbsolute(source.path) ||
    metadata.storageKind !== "local_ref" || metadata.recoverability !== "metadata_only" ||
    metadata.errorCode || contentBlock.type !== "text" || attachment.mime !== "application/octet-stream"
  ) return undefined;
  return /\.(?:docx|xlsx|pptx|odt|ods|odp|rtf|epub|ipynb)$/iu.test(source.path) ? source.path : undefined;
}

export function externalAgentPromptBlocks(
  input: string,
  attachments: ResolvedTurnAttachment[] | undefined,
  agentTitle: string,
): ExternalAgentPromptBlock[] {
  const blocks: ExternalAgentPromptBlock[] = [];
  if (input.trim()) blocks.push({ type: "text", text: input });
  for (const attachment of attachments ?? []) {
    const path = localDocumentPath(attachment);
    if (path) {
      blocks.push({ type: "text", text: `Attached document path: ${JSON.stringify(path)}` });
      continue;
    }
    const match = /^data:([^;,]+);base64,(.*)$/su.exec(attachment.url);
    if (!attachment.mime.startsWith("image/") || !match?.[2]) {
      throw new Error(`${agentTitle} cannot use this attachment. Remove ${attachment.filename ?? "the attachment"} and try again.`);
    }
    blocks.push({ type: "image", data: match[2], mimeType: match[1] ?? attachment.mime });
  }
  return blocks;
}
