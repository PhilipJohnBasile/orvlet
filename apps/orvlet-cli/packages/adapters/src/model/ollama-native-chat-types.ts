export type OllamaJsonRecord = Record<string, unknown>;
export type OllamaProviderFetch = typeof globalThis.fetch;

export interface OllamaNativeChatOptions {
  readonly baseURL: string;
  readonly modelId: string;
  readonly numCtx: number;
  readonly providerTemplateId?: string | null;
  /** Kept across tool rounds so OpenAI tool call IDs can be translated back to native tool names. */
  readonly toolCallNames: Map<string, string>;
}

export function asOllamaRecord(value: unknown): OllamaJsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as OllamaJsonRecord)
    : undefined;
}

export function trimOllamaToolCallNames(names: Map<string, string>): void {
  while (names.size > 10_000) {
    const oldest = names.keys().next().value;
    if (oldest === undefined) return;
    names.delete(oldest);
  }
}
