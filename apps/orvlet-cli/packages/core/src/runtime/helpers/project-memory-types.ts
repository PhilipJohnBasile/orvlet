// Types of the project memory extraction agent, kept apart from its implementation so
// AgentRuntimeInternal can name the scheduler without importing the agent (no import cycle).
import type { AgentTelemetryCausation, ModelApiOperation } from "@orvlet/contracts";
import type { Model, ModelToolContract, TraceContext } from "../deps.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import type { ReadFileStateMap } from "../../tool/types.js";
import type { MemoryExtractionScheduler, MemoryExtractionSnapshot } from "../../memory/extraction.js";
import type { AgentRuntimeConfig } from "../types.js";

export interface ProjectMemoryAgentContext {
  causation?: AgentTelemetryCausation;
  memoryRoot: string;
  providerEntries: readonly RuntimeMessageEntry[];
  midConversationSystem: AgentRuntimeConfig["midConversationSystem"];
  model: Model;
  operation: ModelApiOperation;
  readFileState: ReadFileStateMap;
  tools: readonly ModelToolContract[];
  traceContext: TraceContext;
  workingDirectory: string;
  workspaceRoot: string;
}

export interface ProjectMemoryExtractionSnapshot
  extends MemoryExtractionSnapshot, ProjectMemoryAgentContext {}

export type ProjectMemoryExtractionScheduler =
  MemoryExtractionScheduler<ProjectMemoryExtractionSnapshot>;
