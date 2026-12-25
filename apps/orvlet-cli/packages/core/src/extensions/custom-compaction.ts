import {
  MAX_EXTENSION_COMPACTION_INPUT_BYTES,
  MAX_EXTENSION_COMPACTION_SUMMARY_CHARS,
} from "./types.js";
import type { ExtensionCompactionInput, ExtensionCompactionProviderDefinition, RuntimeExtensionPort } from "./types.js";

/**
 * Calls the first compaction provider in a task's admitted extension snapshot. The copy is
 * detached from canonical history, contains JSON data only, and cannot be changed by the handler.
 */
export async function invokeExtensionCompactionProvider(input: {
  entries: readonly unknown[];
  extensionPort?: RuntimeExtensionPort;
  workspacePath: string;
  sessionId: string;
  trigger: string;
  signal?: AbortSignal;
}): Promise<{ summary: string } | undefined> {
  let provider: ExtensionCompactionProviderDefinition | undefined;
  try {
    provider = input.extensionPort?.compactionProviders()[0];
  } catch {
    return undefined;
  }
  if (!provider) return undefined;

  let serialized: string;
  try {
    serialized = JSON.stringify(input.entries) ?? "";
  } catch {
    return undefined;
  }
  if (
    serialized.length === 0 ||
    Buffer.byteLength(serialized, "utf8") > MAX_EXTENSION_COMPACTION_INPUT_BYTES
  ) {
    return undefined;
  }

  let entries: unknown[];
  try {
    const parsed: unknown = JSON.parse(serialized);
    if (!Array.isArray(parsed)) return undefined;
    entries = parsed;
  } catch {
    return undefined;
  }
  deepFreezeJson(entries);

  const signal = input.signal ?? new AbortController().signal;
  const invocation: ExtensionCompactionInput = {
    entries,
    workspacePath: input.workspacePath,
    sessionId: input.sessionId,
    trigger: input.trigger,
    signal,
  };
  try {
    const result = await provider.invoke(invocation);
    if (signal.aborted || !result.ok) return undefined;
    if (
      typeof result.summary !== "string" ||
      result.summary.trim().length === 0 ||
      result.summary.length > MAX_EXTENSION_COMPACTION_SUMMARY_CHARS
    ) {
      return undefined;
    }
    return { summary: result.summary.trim() };
  } catch {
    return undefined;
  }
}

function deepFreezeJson(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) deepFreezeJson(child);
  Object.freeze(value);
}
