import type { OrvletEngineLoadOptions } from "@orvlet/shared";
import { orvletEngineAdditionalLoadFields, orvletEnginePerformanceFields } from "@orvlet/shared";

export interface EngineAdvancedLoadDraft extends KeyValueDraft {
  moeCacheBytes?: string;
  ggufBatchSize?: string;
  ggufMicroBatchSize?: string;
  maxImageTokens?: string;
  kvHotCacheMB?: string;
  kvPoolTokens?: string;
  expertShare?: OrvletEngineLoadOptions["expertShare"];
  textOnly?: boolean;
  fusedDecode?: boolean;
}

export interface KeyValueDraft {
  kvKeyBits?: OrvletEngineLoadOptions["kvKeyBits"];
  kvValueBits?: OrvletEngineLoadOptions["kvValueBits"];
  kvValueMode?: OrvletEngineLoadOptions["kvValueMode"];
  kvGroupSize?: OrvletEngineLoadOptions["kvGroupSize"];
}

const numericLoadFields = ["moeCacheBytes", "ggufBatchSize", "ggufMicroBatchSize", "maxImageTokens", "kvHotCacheMB", "kvPoolTokens"] as const;

export function advancedLoadFields(choices: EngineAdvancedLoadDraft, gguf: boolean): OrvletEngineLoadOptions {
  const input: OrvletEngineLoadOptions = {
    kvKeyBits: choices.kvKeyBits,
    kvValueBits: choices.kvValueBits,
    kvValueMode: choices.kvValueMode,
    kvGroupSize: choices.kvGroupSize,
    maxImageTokens: numericChoice(choices.maxImageTokens),
    ...(gguf ? {
      moeCacheBytes: numericChoice(choices.moeCacheBytes),
      ggufBatchSize: numericChoice(choices.ggufBatchSize),
      ggufMicroBatchSize: numericChoice(choices.ggufMicroBatchSize),
      kvPoolTokens: numericChoice(choices.kvPoolTokens),
    } : {
      kvHotCacheMB: numericChoice(choices.kvHotCacheMB),
      expertShare: choices.expertShare,
      fusedDecode: choices.fusedDecode ? {} : undefined,
    }),
    ...(choices.textOnly && !gguf ? { textOnly: true } : {}),
  };
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

export function advancedLoadInputError(choices: EngineAdvancedLoadDraft, gguf: boolean): string | undefined {
  const sent = advancedLoadFields(choices, gguf);
  for (const name of numericLoadFields) {
    const field = sent[name];
    if (field === undefined) continue;
    const schema = name === "moeCacheBytes" ? moeCacheSchema : orvletEngineAdditionalLoadFields[name];
    if (!schema.safeParse(field).success) return `Enter a valid ${advancedFieldLabels[name]}.`;
  }
  return undefined;
}

const moeCacheSchema = orvletEnginePerformanceFields.moeCacheBytes;

const numericChoice = (value: string | undefined) => value?.trim() ? Number(value) : undefined;

export const advancedFieldLabels = {
  moeCacheBytes: "GGUF expert cache size (64 MiB–1 TiB, in bytes)",
  ggufBatchSize: "GGUF batch size (32–8192 tokens)",
  ggufMicroBatchSize: "GGUF micro-batch size (32–4096 tokens)",
  maxImageTokens: "image token cap (64–16384 tokens)",
  kvHotCacheMB: "paged KV hot tier (0 or 64–1048576 MB)",
  kvPoolTokens: "GGUF KV pool size (256–4194304 tokens in steps of 256)",
} satisfies Record<(typeof numericLoadFields)[number], string>;
