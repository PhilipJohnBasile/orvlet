// Browser-safe contract of the Local Host's project graph memory (specs/graph-memory.md, row 2958).
import { ServiceChannels } from "@orvlet/shared";
import type { GraphView, IngestionSummary } from "@orvlet/shared/graph-memory-ingest";
import type { SuiteReport } from "@orvlet/shared/graph-memory-evals";
import { createServiceDescriptor } from "../descriptors.js";

export interface GraphMemoryTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

export type RecordedFactKind = "Claim" | "Decision" | "Memory";

export interface GraphMemoryBenchmarkReport {
  when: string;
  passed: boolean;
  skipped: string[];
  suites: SuiteReport[];
  /** Where the live pull request read came from, when one ran. */
  livePullRequest?: { repo: string; pr: number; source: "gh" | "public-rest" } | null;
}

export interface IGraphMemoryService {
  /** The persisted graph of a local project, or null before the first ingestion. */
  getGraph(target: GraphMemoryTarget): Promise<GraphView | null>;
  /** Deterministic ingestion of repository, branch, commit, files, symbols and the project's tasks. */
  ingestWorkspace(target: GraphMemoryTarget & { label?: string }): Promise<{ view: GraphView; summary: IngestionSummary }>;
  /** The model write path: always stored `verified: false`, even when it asks to be verified. */
  recordFact(params: { target: GraphMemoryTarget; kind: RecordedFactKind; label: string; data?: Record<string, unknown> }): Promise<{ view: GraphView; nodeId: string; verified: false; downgraded: boolean }>;
  /** Removes a fact; verified evidence needs an explicit override. */
  forgetFact(params: { target: GraphMemoryTarget; id: string; allowVerified?: boolean }): Promise<{ removed: boolean; view: GraphView | null }>;
  /** Runs the graph memory benchmarks in the Host, optionally reading one real pull request with `gh pr view`. */
  runBenchmarks(params: { repo?: string; pr?: number }): Promise<GraphMemoryBenchmarkReport>;
  /** The last recorded benchmark report, if one ran on this Host. */
  lastBenchmarks(): Promise<GraphMemoryBenchmarkReport | null>;
}

export const IGraphMemoryService = createServiceDescriptor<IGraphMemoryService>(ServiceChannels.GraphMemory);
