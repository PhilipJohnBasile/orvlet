import {
  ReadOutputSchema,
  type ReadAudioOutput,
  type ReadImageOutput,
  type ReadVideoOutput,
  type ModelMessageContent,
  type ReadOutput,
} from "@orvlet/contracts";
import { formatReadTextOutput } from "./read-text.js";
import { delimitedTextNotice } from "./read-office.js";
import { formatReadPdfOutput, formatReadPdfPagesOutput } from "./read-pdf.js";

const FILE_UNCHANGED_STUB =
  "Wasted call — file unchanged since your last Read. Refer to that earlier tool_result instead.";

export function formatReadModelContent(output: unknown): ModelMessageContent {
  const parsed = ReadOutputSchema.safeParse(output);
  if (!parsed.success) {
    return stringifyReadOutputFallback(output);
  }

  return formatReadOutput(parsed.data);
}

function formatReadOutput(output: ReadOutput): ModelMessageContent {
  switch (output.type) {
    case "text": {
      // specs/document-reading.md: CSV/TSV reads name their rows and columns first.
      const notice = delimitedTextNotice(output);
      const formatted = formatReadTextOutput(output);
      return notice ? `<system-reminder>${notice}</system-reminder>\n\n${formatted}` : formatted;
    }
    case "file_unchanged":
      return FILE_UNCHANGED_STUB;
    case "image":
      return formatReadImageOutput(output);
    case "video":
      return formatReadVideoOutput(output);
    case "audio":
      return formatReadAudioOutput(output);
    case "pdf":
      return formatReadPdfOutput(output);
    case "parts":
      return formatReadPdfPagesOutput(output);
    case "notebook":
      return stringifyReadOutputFallback(output);
  }
}

function formatReadImageOutput(output: ReadImageOutput): ModelMessageContent {
  const imageBlock = {
    type: "image" as const,
    mediaType: output.mimeType,
    dataUrl: `data:${output.mimeType};base64,${output.base64}`,
    source: {
      id: "read-image",
      kind: "inline" as const,
      mimeType: output.mimeType,
      placeholder: "Read image",
      sizeBytes: output.originalSize,
    },
  };
  // Size tips tool result will give provider-visible content Changes whether or not;
  // The results are kept only by the media block, dimensions Stay structured output of UI and the use of debugging.
  // A refused `original` request tells the model why the image is downscaled.
  return output.detailNote ? [imageBlock, { type: "text" as const, text: output.detailNote }] : [imageBlock];
}

// Combined with the picture: tool result Only the media block; OpenAI The system provider by
// tool-result-media-projection Destroyed in the back user part (AI SDK tool result none video part the variable).
function formatReadVideoOutput(output: ReadVideoOutput): ModelMessageContent {
  const videoBlock = {
    type: "video" as const,
    mediaType: output.mimeType,
    dataUrl: output.filePath && !output.base64 ? "" : `data:${output.mimeType};base64,${output.base64}`,
    source: {
      id: "read-video",
      kind: output.filePath ? "local_file" as const : "inline" as const,
      ...(output.filePath ? { path: output.filePath } : {}),
      mimeType: output.mimeType,
      placeholder: "Read video",
      sizeBytes: output.originalSize,
    },
  };
  return [videoBlock];
}

// The audio goes out as a file block, like attached audio; a model without audio input gets the usual note.
function formatReadAudioOutput(output: ReadAudioOutput): ModelMessageContent {
  return [
    {
      type: "file" as const,
      mediaType: output.mimeType,
      name: "audio",
      dataUrl: `data:${output.mimeType};base64,${output.base64}`,
      source: {
        id: "read-audio",
        kind: "inline" as const,
        mimeType: output.mimeType,
        placeholder: "Read audio",
        sizeBytes: output.originalSize,
      },
    },
  ];
}

function stringifyReadOutputFallback(output: unknown): string {
  if (typeof output === "string") return output;
  return JSON.stringify(output) ?? "";
}
