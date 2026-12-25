// Images a tool result carries for the transcript (specs/tui.md, "Inline image previews"):
// browser screenshots (`node_repl_images`) and Computer Use media (`cua`), each already bounded
// by its contract schema. Presentation only; anything unrecognized yields no images.
import type { Message } from "./app-model.js";
import { asRecord, stringField } from "./state.js";

const MAX_TOOL_RESULT_IMAGES = 4;
const MAX_IMAGE_BASE64_CHARS = 400_000;

function arrayField(record: Record<string, unknown>, key: string): unknown[] {
  const value = record[key];
  return Array.isArray(value) ? value : [];
}

function imageDataUrl(mimeType: unknown, base64: unknown): string | undefined {
  if (typeof mimeType !== "string" || !/^image\/[a-z0-9.+-]+$/iu.test(mimeType)) return undefined;
  if (typeof base64 !== "string" || base64.length === 0 || base64.length > MAX_IMAGE_BASE64_CHARS) return undefined;
  return `data:${mimeType};base64,${base64}`;
}

export type ToolResultImage = { dataUrl: string; label: string };

/** The images of one tool result display payload. */
export function imagesFromToolResultDisplay(display: unknown): ToolResultImage[] {
  const record = asRecord(display);
  const kind = stringField(record, "kind");
  const images: ToolResultImage[] = [];
  if (kind === "node_repl_images") {
    for (const entry of arrayField(record, "images")) {
      const image = asRecord(entry);
      const dataUrl = imageDataUrl(image.mimeType, image.base64);
      if (dataUrl) images.push({ dataUrl, label: `screenshot ${images.length + 1}` });
      if (images.length >= MAX_TOOL_RESULT_IMAGES) break;
    }
  } else if (kind === "cua") {
    for (const entry of arrayField(record, "media")) {
      const media = asRecord(entry);
      const dataUrl = imageDataUrl(media.mimeType, media.data);
      if (dataUrl) images.push({ dataUrl, label: `screenshot ${images.length + 1}` });
      if (images.length >= MAX_TOOL_RESULT_IMAGES) break;
    }
  }
  return images;
}

/** The images of a ToolCallResult event payload (`payload.result.display`). */
export function imagesFromToolResultPayload(payload: Record<string, unknown>): ToolResultImage[] {
  return imagesFromToolResultDisplay(asRecord(payload.result).display);
}

/** Adds images to the message holding the tool part, without duplicates (exported for tests). */
export function attachImagesToToolMessage(
  messages: Message[],
  toolCallId: string,
  images: ToolResultImage[],
): Message[] {
  if (images.length === 0) return messages;
  return messages.map((message) => {
    if (!message.parts?.some((part) => part.type === "tool" && part.toolCallId === toolCallId)) return message;
    const known = new Set((message.images ?? []).map((image) => image.dataUrl));
    const added = images.filter((image) => !known.has(image.dataUrl));
    return added.length > 0 ? { ...message, images: [...(message.images ?? []), ...added] } : message;
  });
}
