// ACP prompt content blocks → one Orvlet prompt (specs/acp.md, "Prompt turn").
import type { UserPromptInput } from "../app/types.js";
import { AcpError, AcpErrorCode, type AcpContentBlock } from "./protocol.js";

type PromptAttachment = NonNullable<UserPromptInput["attachments"]>[number];

export function acpPromptToOrvletInput(blocks: readonly AcpContentBlock[]): UserPromptInput {
  const text: string[] = [];
  const context: string[] = [];
  const attachments: PromptAttachment[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        text.push(block.text);
        break;
      case "resource_link":
        text.push(`[@${escapeLinkText(block.name || block.uri)}](${block.uri})`);
        break;
      case "image":
        attachments.push(imageAttachment(block.mimeType, block.data, attachments.length));
        break;
      case "resource": {
        const resource = block.resource;
        if ("text" in resource) {
          context.push(`<context ref="${escapeAttribute(resource.uri)}">\n${resource.text}\n</context>`);
        } else if (resource.mimeType && /^image\/[a-z0-9.+-]+$/iu.test(resource.mimeType)) {
          attachments.push(imageAttachment(resource.mimeType, resource.blob, attachments.length));
        } else {
          throw new AcpError(
            AcpErrorCode.InvalidParams,
            "Binary resources other than images are not supported in prompts.",
          );
        }
        break;
      }
      case "audio":
        throw new AcpError(AcpErrorCode.InvalidParams, "Audio prompts are not supported.");
    }
  }
  const joined = [text.join(" ").trim(), ...context].filter((part) => part.length > 0).join("\n\n");
  if (joined.length === 0 && attachments.length === 0)
    throw new AcpError(AcpErrorCode.InvalidParams, "The prompt has no text or image content.");
  return attachments.length > 0 ? { text: joined, attachments } : { text: joined };
}

function imageAttachment(mimeType: string, data: string, index: number): PromptAttachment {
  if (!/^[A-Za-z0-9+/=\s]+$/u.test(data))
    throw new AcpError(AcpErrorCode.InvalidParams, "Image data must be base64.");
  const extension = mimeType.split("/")[1]?.split("+")[0] ?? "img";
  return {
    type: "image",
    content: `data:${mimeType};base64,${data.replace(/\s+/gu, "")}`,
    filename: `image-${index + 1}.${extension}`,
    mimeType,
  };
}

function escapeLinkText(value: string): string {
  return value.replace(/[[\]]/gu, "\\$&");
}

function escapeAttribute(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;").replace(/</gu, "&lt;");
}
