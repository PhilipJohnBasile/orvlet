// The runtime's records of saved large tool outputs, by content hash (specs/local-model-agent-aids.md
// "Exact original by hash"). Live outputs are registered by the result serializer; after a restart
// the persisted tool-part metadata of this session names them. Tool output text is never trusted
// as a record: a path is accepted only from these runtime-written sources.

import { readFile } from "node:fs/promises";
import { READ_TOOL_OUTPUT_TOOL_NAME, toolResultSerializationMetadataSchema } from "@orvlet/contracts";
import { isBashSanitizedOutputPath, verifyBashSanitizedOutputReceipt } from "@orvlet/shared/bash-sanitized-output";
import {
  createReadToolOutputToolEntry,
  ToolOutputIndex,
  type ToolOutputLocator,
  type ToolOutputRecord,
} from "../../tool/tool-output-retrieval.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { modelVisibleMessages } from "../../session-context/private-messages.js";
import { resolveBuiltInToolAllowlist } from "./tool-allowlist.js";

const indexes = new WeakMap<object, ToolOutputIndex>();

export function toolOutputIndexFor(runtime: object): ToolOutputIndex {
  let index = indexes.get(runtime);
  if (!index) {
    index = new ToolOutputIndex();
    indexes.set(runtime, index);
  }
  return index;
}

export function createRuntimeToolOutputLocator(
  runtime: Pick<AgentRuntimeInternal, "sessionId" | "sessionStore">,
): ToolOutputLocator {
  const index = toolOutputIndexFor(runtime);
  const readable = (record: Readonly<ToolOutputRecord>): Promise<boolean> => {
    if (!record.outputSanitized && !isBashSanitizedOutputPath(record.path)) return Promise.resolve(true);
    return verifyBashSanitizedOutputReceipt({
      outputFile: record.path,
      ...(record.outputSanitizationGeneration !== undefined
        ? { expectedGeneration: record.outputSanitizationGeneration } : {}),
      readFile: (path) => readFile(path, "utf8"),
    });
  };
  return async (sha256) => {
    const live = index.getRecord(sha256);
    if (live && await readable(live)) return live.path;
    const store = runtime.sessionStore;
    if (!store) return undefined;
    // Only model-visible rows: a private shell message's saved output is never returned to a model.
    const messages = modelVisibleMessages(await store.messages({ sessionID: runtime.sessionId }));
    for (const message of messages) {
      for (const part of message.parts) {
        if (part.type !== "tool" || part.state.status !== "completed") continue;
        const metadata = part.state.metadata as Record<string, unknown> | undefined;
        const parsed = toolResultSerializationMetadataSchema.safeParse(metadata?.serialization);
        if (!parsed.success) continue;
        const {
          reduction,
          artifactPath,
          outputSanitized,
          outputSanitizationGeneration,
        } = parsed.data;
        if (reduction?.sha256 === sha256 && artifactPath) {
          const provenance = {
            ...(outputSanitized ? { outputSanitized } : {}),
            ...(outputSanitizationGeneration !== undefined ? { outputSanitizationGeneration } : {}),
          };
          if (!await readable({ path: artifactPath, ...provenance })) continue;
          index.register(sha256, artifactPath, provenance);
          return artifactPath;
        }
      }
    }
    return undefined;
  };
}

/** Registers ReadToolOutput; a task with a tool list gets it where it may Read (or names it). */
export function registerRuntimeReadToolOutput(runtime: AgentRuntimeInternal): void {
  const builtInAllowlist = resolveBuiltInToolAllowlist(runtime.config);
  if (
    !runtime.registry.has(READ_TOOL_OUTPUT_TOOL_NAME) &&
    !runtime.config.toolDisallowlist?.includes(READ_TOOL_OUTPUT_TOOL_NAME) &&
    (!builtInAllowlist ||
      builtInAllowlist.includes("Read") ||
      builtInAllowlist.includes(READ_TOOL_OUTPUT_TOOL_NAME))
  ) {
    runtime.registry.register(createReadToolOutputToolEntry(createRuntimeToolOutputLocator(runtime)));
  }
}
