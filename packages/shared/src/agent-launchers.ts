/** Public pure contract for specs/agent-launchers.md. */
import type { OrvletAgentKeySummary } from "./orvlet-engine-agent-keys.js";

export * from "./agentLauncherCatalog.js";
export * from "./agentLauncherEndpoint.js";
export * from "./agentLauncherCommands.js";

import type {
  AgentLauncherProtocol,
  AgentLauncherTargetId,
} from "./agentLauncherCatalog.js";

export interface AgentLauncherSetupRecord {
  targetId: AgentLauncherTargetId;
  path: string;
  /** Null when the file did not exist before Orvlet wrote it. */
  backupPath: string | null;
  writtenSha256: string;
  endpointOrigin: string;
  model: string;
  at: number;
}

export interface AgentLauncherCheckRecord {
  targetId: AgentLauncherTargetId;
  model: string;
  endpointOrigin: string;
  protocol: AgentLauncherProtocol;
  result: "passed" | "failed";
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** Last 400 characters of output, for a failed check. */
  outputTail?: string;
  at: number;
}

export interface AgentLauncherListItem {
  id: AgentLauncherTargetId;
  title: string;
  summary: string;
  installed: boolean;
  /** Resolved executable path when installed. */
  path?: string;
  installHint: string;
  protocols: AgentLauncherProtocol[];
  launchNeedsSetup: boolean;
  checkable: boolean;
  /** The file Set up writes, when the target supports it. */
  setupPath?: string;
  setup?: AgentLauncherSetupRecord;
  /** Startup-prompt size measured on this Mac by Check, per installed agent version (row 3081). */
  promptMeasurement?: { agentVersion: string; tokens: number; measuredAt: number; source?: "model-tokenizer" | "estimate" };
}

export interface AgentLauncherListResult {
  targets: AgentLauncherListItem[];
  checks: AgentLauncherCheckRecord[];
  /** Engine keys are summaries only; their text is available only through explicit Copy key. */
  agentKeys?: OrvletAgentKeySummary[];
  /** Set when setups.json or checks.json could not be read (never rewritten silently). */
  stateError?: string;
}

export interface AgentLauncherDiffLine {
  kind: "context" | "added" | "removed";
  text: string;
}

export interface AgentLauncherSetupPreview {
  targetId: AgentLauncherTargetId;
  path: string;
  exists: boolean;
  /** SHA-256 of the file as read for the preview ("" when absent); Apply refuses a changed file. */
  beforeSha256: string;
  /** SHA-256 of the redacted preview text; Apply refuses a changed endpoint, model or provider port. */
  previewSha256: string;
  after: string;
  diff: AgentLauncherDiffLine[];
}

export interface AgentLauncherPreparedLaunch {
  launchId: string;
  title: string;
  cwd: string;
  /** For display: argv quoted, with the variables Orvlet sets. */
  commandLine: string;
  env: Record<string, string>;
  /** Row 3081: the context the Engine now holds for this launch (Claude Code loads 128K when the model supports it). */
  contextTokens?: number;
  /** Row 3081: what Orvlet did about the context, or why it left it alone. */
  contextNote?: string;
  /** Row 3081: this is the first launch of this agent version, so its startup prompt is measured while it runs. */
  measuringPromptFit?: boolean;
}
export * from "./agentLauncherHarnessRuntime.js";
