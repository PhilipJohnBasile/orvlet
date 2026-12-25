// One model request per corpus item (specs/qualitative-research-coding.md, "One request per
// item"): the rubric as the system message, the item as the user message, the structured-output
// contract when the model declares it, and the reply turned into a coding entry.
import type { ModelInputMessage } from "@orvlet/contracts";
import {
  RESEARCH_CODING_MAX_OUTPUT_TOKENS,
  codingRequestMessages,
  entryIsUncertain,
  parseCodingReply,
  type CodingMessagePart,
  type ResearchCodingCode,
  type ResearchCodingEntry,
  type ResearchCodingProject,
} from "@orvlet/shared/research-coding";
import { sha256Text } from "../eval-experiment-report.js";
import type { OpenedHeadlessApp } from "../headless-app.js";
import { isStructuredOutputUnsupported, type EntryBase, type LoadedItem } from "./research-coding-inputs.js";

export const RESEARCH_CODING_QUERY_SOURCE = "research_coding";

export type StructuredOutputMode = "json-schema" | "text";

export interface CodingReply {
  text: string;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number } | null;
  costUsd: number | null;
  structuredOutput: StructuredOutputMode;
  /** True when the first attempt was refused before anything was sent and the request must be sent again. */
  resend: boolean;
}

export interface CodingRequestInput {
  opened: OpenedHeadlessApp;
  project: ResearchCodingProject;
  loadedItem: LoadedItem;
  contractText: string;
  jsonSchema: Record<string, unknown>;
  selection: { providerId: string; modelId: string; options?: { reasoningLevel?: string } };
  structuredOutput: StructuredOutputMode;
  abortSignal: AbortSignal;
}

function modelContentPart(part: CodingMessagePart) {
  return part.type === "text"
    ? ({ type: "text", text: part.text } as const)
    : ({ type: "image", mediaType: part.mediaType, dataUrl: part.dataUrl } as const);
}

/**
 * Sends the item through the ordinary provider adapter. A model that refuses the JSON-schema
 * contract before anything is sent asks for one resend in text mode; every other error is the
 * caller's to classify.
 */
export async function requestCoding(input: CodingRequestInput): Promise<CodingReply> {
  const messages = codingRequestMessages({
    project: input.project,
    item: input.loadedItem.item,
    modality: input.loadedItem.modality,
    contractText: input.contractText,
    ...(input.loadedItem.dataUrl
      ? { imageDataUrl: { mediaType: input.loadedItem.mediaType!, dataUrl: input.loadedItem.dataUrl } }
      : {}),
  });
  const modelMessages: ModelInputMessage[] = [
    { role: "system", content: messages.system },
    { role: "user", content: messages.user.map(modelContentPart) },
  ];
  try {
    const result = await input.opened.app.generateWorkspaceText(
      {
        selection: input.selection,
        messages: modelMessages,
        querySource: RESEARCH_CODING_QUERY_SOURCE,
        temperature: input.project.temperature,
        maxOutputTokens: RESEARCH_CODING_MAX_OUTPUT_TOKENS,
        ...(input.structuredOutput === "json-schema" ? { responseJsonSchema: input.jsonSchema } : {}),
      },
      { abortSignal: input.abortSignal },
    );
    return {
      text: result.text,
      usage: result.usage
        ? {
            promptTokens: Math.floor(result.usage.inputTokens ?? 0),
            completionTokens: Math.floor(result.usage.outputTokens ?? 0),
            totalTokens: Math.floor(result.usage.totalTokens ?? 0),
          }
        : null,
      costUsd: result.costUsd ?? null,
      structuredOutput: input.structuredOutput,
      resend: false,
    };
  } catch (error) {
    if (input.structuredOutput === "json-schema" && isStructuredOutputUnsupported(error)) {
      return { text: "", usage: null, costUsd: null, structuredOutput: "text", resend: true };
    }
    throw error;
  }
}

/** The reply as a coding entry: parsed codes, or a `parse` / `invalid-value` failure with the reply kept. */
export function codingEntryFromReply(
  reply: CodingReply,
  base: EntryBase,
  codes: readonly ResearchCodingCode[],
  durationMs: number,
  loadedItem: LoadedItem,
): ResearchCodingEntry {
  const replySha256 = sha256Text(reply.text);
  const parsed = parseCodingReply(reply.text, codes);
  if (!parsed.ok) {
    return {
      ...base,
      replySha256,
      codes: null,
      uncertain: false,
      usage: reply.usage,
      costUsd: reply.costUsd,
      durationMs,
      status: "failed",
      failure: { reason: parsed.reason, detail: parsed.detail },
    };
  }
  return {
    ...base,
    ...(loadedItem.modality === "observation" ? { codedFrom: "observation" as const } : {}),
    replySha256,
    codes: parsed.codes,
    uncertain: entryIsUncertain(parsed.codes),
    usage: reply.usage,
    costUsd: reply.costUsd,
    durationMs,
    status: "coded",
  };
}
