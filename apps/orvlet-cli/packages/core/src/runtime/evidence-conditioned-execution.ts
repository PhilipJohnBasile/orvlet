// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Opt-in Evidence-Conditioned Execution Loop (ECLoop, arXiv:2607.28815) and Termination-Lag
// Auto-Checkpoint (arXiv:2611.14960). Single task-scoped owner on AgentRuntime; off by default.
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ToolExecutionResult } from "../tool/types.js";
import {
  GREEN_PATCH_CHECKPOINT_MAX_BYTES,
  boundUtf8Text,
  captureWorkspaceGitDiff,
  isGitCommitCommand,
  isWorkspaceTestCommand,
  sha256Hex,
  type GreenPatchCheckpoint,
  type TerminationLagWarning,
  type WorkspaceDiffCapturer,
} from "./evidence-green-checkpoint.js";
import {
  COMPLETION_CLAIM_REGEX,
  MUTATING_FILE_TOOLS,
  SYMBOL_SEARCH_TOOLS,
  defaultFileExists,
  extractBashExitCode,
  extractMutatingTargetPaths,
  extractSymbolsFromText,
  isRecord,
  readStringField,
} from "./evidence-ledger-helpers.js";

export {
  GREEN_PATCH_CHECKPOINT_MAX_BYTES,
  boundUtf8Text,
  captureWorkspaceGitDiff,
  isGitCommitCommand,
  isWorkspaceTestCommand,
  type CapturedWorkspaceDiff,
  type GreenPatchCheckpoint,
  type TerminationLagWarning,
  type WorkspaceDiffCapturer,
} from "./evidence-green-checkpoint.js";
export {
  ECLOOP_ENV_VAR,
  resolveEvidenceConditionedExecutionConfig,
  type EvidenceConditionedExecutionConfig,
  type EvidenceConditionedExecutionOptions,
  type ResolvedEvidenceConditionedExecutionConfig,
} from "./evidence-ledger-helpers.js";

export interface EvidenceTestExecution {
  command: string;
  exitCode: number;
  timestamp: number;
  step: number;
}

export interface EvidencePostponement {
  postponed: true;
  code: "ECLOOP_MISSING_EVIDENCE";
  toolName: string;
  targetPaths: string[];
  missingConditions: string[];
  suggestedActions: string[];
  message: string;
}

export interface EvidenceConditionLedgerOptions {
  workspaceRoot: string;
  maxCheckpointBytes?: number;
  now?: () => number;
  captureDiff?: WorkspaceDiffCapturer;
  fileExists?: (absolutePath: string) => Promise<boolean>;
}

/** Deterministic, zero-LLM-call, task-scoped evidence ledger owned by AgentRuntime. */
export class EvidenceConditionLedger {
  readonly filesRead = new Set<string>();
  readonly symbolsOrCallersSearched = new Set<string>();
  readonly testsExecuted: EvidenceTestExecution[] = [];
  readonly mutatedFilesSinceLastGreenTest = new Set<string>();
  readonly terminationLagWarnings: TerminationLagWarning[] = [];

  private readonly workspaceRoot: string;
  private readonly maxCheckpointBytes: number;
  private readonly now: () => number;
  private readonly captureDiff: WorkspaceDiffCapturer;
  private readonly fileExists: (absolutePath: string) => Promise<boolean>;
  private stepCount = 0;
  private firstGreenCheckpoint?: GreenPatchCheckpoint;
  private lastGreenCheckpoint?: GreenPatchCheckpoint;

  constructor(options: EvidenceConditionLedgerOptions) {
    this.workspaceRoot = resolve(options.workspaceRoot);
    this.maxCheckpointBytes = options.maxCheckpointBytes ?? GREEN_PATCH_CHECKPOINT_MAX_BYTES;
    this.now = options.now ?? Date.now;
    this.captureDiff = options.captureDiff ?? captureWorkspaceGitDiff;
    this.fileExists = options.fileExists ?? defaultFileExists;
  }

  getStepCount(): number {
    return this.stepCount;
  }

  getFirstGreenPatchCheckpoint(): GreenPatchCheckpoint | undefined {
    return this.firstGreenCheckpoint;
  }

  getLastGreenPatchCheckpoint(): GreenPatchCheckpoint | undefined {
    return this.lastGreenCheckpoint;
  }

  getTerminationLagWarnings(): readonly TerminationLagWarning[] {
    return this.terminationLagWarnings;
  }

  reset(): void {
    this.filesRead.clear();
    this.symbolsOrCallersSearched.clear();
    this.testsExecuted.length = 0;
    this.mutatedFilesSinceLastGreenTest.clear();
    this.terminationLagWarnings.length = 0;
    this.stepCount = 0;
    this.firstGreenCheckpoint = undefined;
    this.lastGreenCheckpoint = undefined;
  }

  /** Normalizes a path inside `workspaceRoot` to a POSIX relative path; returns undefined if outside. */
  normalizeWorkspacePath(
    inputPath: string,
    workingDirectory: string = this.workspaceRoot,
    workspaceRoot: string = this.workspaceRoot,
  ): { absolutePath: string; relativePath: string } | undefined {
    const trimmed = inputPath.trim();
    if (!trimmed) return undefined;
    const root = resolve(workspaceRoot);
    const base = resolve(workingDirectory);
    const absolutePath = isAbsolute(trimmed) ? resolve(trimmed) : resolve(base, trimmed);
    const rel = relative(root, absolutePath);
    if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
      return undefined;
    }
    const posixRel = sep === "\\" ? rel.replaceAll("\\", "/") : rel;
    return { absolutePath, relativePath: posixRel };
  }

  /** Evaluates evidence conditions before a tool call executes; returns structured postponement when unmet. */
  async evaluateToolAdmission(
    toolName: string,
    input: unknown,
    context: { workingDirectory: string; workspaceRoot: string },
  ): Promise<EvidencePostponement | undefined> {
    if (MUTATING_FILE_TOOLS.has(toolName)) {
      const targets = extractMutatingTargetPaths(toolName, input, true);
      const missingPaths: string[] = [];
      for (const target of targets) {
        const normalized = this.normalizeWorkspacePath(target, context.workingDirectory, context.workspaceRoot);
        if (!normalized || this.filesRead.has(normalized.relativePath)) continue;
        if (!(await this.fileExists(normalized.absolutePath))) continue;
        missingPaths.push(normalized.relativePath);
      }
      if (missingPaths.length === 0) return undefined;
      const missingConditions = missingPaths.map((filePath) => `file_not_read:${filePath}`);
      if (this.symbolsOrCallersSearched.size === 0) {
        missingConditions.push("symbol_or_caller_context_unobserved");
      }
      const suggestedActions = [
        ...missingPaths.map((filePath) => `Read "${filePath}" to observe its current contents before mutating it.`),
        "Inspect callers or symbol definitions with Grep, Glob, or LSP tools if changing shared signatures.",
      ];
      return {
        postponed: true,
        code: "ECLOOP_MISSING_EVIDENCE",
        toolName,
        targetPaths: missingPaths,
        missingConditions,
        suggestedActions,
        message: [
          `[ECLoop postponed ${toolName}] Missing required workspace evidence before editing existing file(s): ${missingPaths.join(", ")}.`,
          `Missing conditions: ${missingConditions.join(", ")}.`,
          `Required next steps: ${suggestedActions.join(" ")}`,
          "Retry the edit once the file contents and relevant context have been observed.",
        ].join("\n"),
      };
    }

    if (toolName === "Bash" && isRecord(input)) {
      const command = readStringField(input, ["command"]);
      if (command && isGitCommitCommand(command) && this.mutatedFilesSinceLastGreenTest.size > 0) {
        const unverified = [...this.mutatedFilesSinceLastGreenTest].sort();
        const missingConditions = unverified.map((filePath) => `unverified_mutation:${filePath}`);
        const suggestedActions = [
          "Run the relevant workspace test command and observe exitCode 0 before running git commit.",
        ];
        return {
          postponed: true,
          code: "ECLOOP_MISSING_EVIDENCE",
          toolName,
          targetPaths: unverified,
          missingConditions,
          suggestedActions,
          message: [
            `[ECLoop postponed Bash commit] ${unverified.length} modified workspace file(s) have not been verified by a passing test command: ${unverified.join(", ")}.`,
            `Missing conditions: ${missingConditions.join(", ")}.`,
            `Required next steps: ${suggestedActions.join(" ")}`,
          ].join("\n"),
        };
      }
    }
    return undefined;
  }

  /** Observes a completed tool call, updating ledger sets, First-Test-Green checkpoints, and regression warnings. */
  async observeToolResult(params: {
    toolName: string;
    input: unknown;
    result: ToolExecutionResult;
    workingDirectory: string;
    workspaceRoot: string;
  }): Promise<{ greenCheckpoint?: GreenPatchCheckpoint; terminationLagWarning?: TerminationLagWarning }> {
    const { toolName, input, result, workingDirectory, workspaceRoot } = params;
    this.stepCount += 1;

    if (toolName === "Read" && result.success && isRecord(input)) {
      const target = readStringField(input, ["file_path", "path"]);
      if (target) {
        const normalized = this.normalizeWorkspacePath(target, workingDirectory, workspaceRoot);
        if (normalized) {
          this.filesRead.add(normalized.relativePath);
          this.symbolsOrCallersSearched.add(`file:${normalized.relativePath}`);
        }
      }
      const textContent =
        isRecord(result.output) && typeof result.output.content === "string"
          ? result.output.content
          : typeof result.modelContent === "string"
            ? result.modelContent
            : "";
      if (textContent) {
        for (const symbol of extractSymbolsFromText(textContent)) {
          this.symbolsOrCallersSearched.add(symbol);
        }
      }
      return {};
    }

    if (SYMBOL_SEARCH_TOOLS.has(toolName) && result.success && isRecord(input)) {
      const pattern = readStringField(input, ["pattern", "symbol", "query"]);
      if (pattern) this.symbolsOrCallersSearched.add(pattern);
      const targetPath = readStringField(input, ["file_path", "path"]);
      if (targetPath) {
        const normalized = this.normalizeWorkspacePath(targetPath, workingDirectory, workspaceRoot);
        if (normalized) this.symbolsOrCallersSearched.add(`path:${normalized.relativePath}`);
      }
      if (isRecord(result.output)) {
        const filenames = Array.isArray(result.output.filenames)
          ? result.output.filenames
          : Array.isArray(result.output.files)
            ? result.output.files
            : [];
        for (const item of filenames.slice(0, 64)) {
          if (typeof item !== "string") continue;
          const normalized = this.normalizeWorkspacePath(item, workingDirectory, workspaceRoot);
          if (normalized) this.symbolsOrCallersSearched.add(`path:${normalized.relativePath}`);
        }
      }
      return {};
    }

    if (MUTATING_FILE_TOOLS.has(toolName) && result.success) {
      for (const target of extractMutatingTargetPaths(toolName, input, false)) {
        const normalized = this.normalizeWorkspacePath(target, workingDirectory, workspaceRoot);
        if (!normalized) continue;
        this.mutatedFilesSinceLastGreenTest.add(normalized.relativePath);
        this.filesRead.add(normalized.relativePath);
      }
      return {};
    }

    if (toolName === "Bash" && isRecord(input)) {
      const command = readStringField(input, ["command"]);
      const exitCode = extractBashExitCode(result);
      if (command && exitCode !== undefined && isWorkspaceTestCommand(command)) {
        const timestamp = this.now();
        this.testsExecuted.push({ command, exitCode, timestamp, step: this.stepCount });
        if (exitCode === 0) {
          if (this.mutatedFilesSinceLastGreenTest.size > 0) {
            const mutatedFiles = [...this.mutatedFilesSinceLastGreenTest].sort();
            const captured = await this.captureDiff(workspaceRoot, this.maxCheckpointBytes);
            const bounded = boundUtf8Text(captured.diff, this.maxCheckpointBytes);
            const checkpoint: GreenPatchCheckpoint = {
              step: this.stepCount,
              command,
              timestamp,
              hash: sha256Hex(bounded.text),
              diff: bounded.text,
              byteLength: bounded.byteLength,
              truncated: captured.truncated || bounded.truncated,
              isGitRepo: captured.isGitRepo,
              mutatedFiles,
            };
            if (!this.firstGreenCheckpoint) this.firstGreenCheckpoint = checkpoint;
            this.lastGreenCheckpoint = checkpoint;
            this.mutatedFilesSinceLastGreenTest.clear();
            return { greenCheckpoint: checkpoint };
          }
          return {};
        }

        if (this.lastGreenCheckpoint && this.mutatedFilesSinceLastGreenTest.size > 0) {
          const warning: TerminationLagWarning = {
            code: "ECLOOP_TERMINATION_LAG_REGRESSION",
            checkpointStep: this.lastGreenCheckpoint.step,
            checkpointHash: this.lastGreenCheckpoint.hash,
            checkpointCommand: this.lastGreenCheckpoint.command,
            trigger: "test_regression",
            failingCommand: command,
            failingExitCode: exitCode,
            message: `[ECLoop Termination Lag] Tests previously passed at step ${this.lastGreenCheckpoint.step} (checkpoint ${this.lastGreenCheckpoint.hash.slice(0, 12)} via "${this.lastGreenCheckpoint.command}"), but "${command}" failed with exit code ${exitCode} after subsequent edits. Consider reverting to the green checkpoint instead of over-editing.`,
          };
          this.terminationLagWarnings.push(warning);
          return { terminationLagWarning: warning };
        }
      }
    }

    return {};
  }

  /** Emits a Termination-Lag warning if the turn hits its tool-step / turn budget with unverified edits. */
  evaluateTurnBudgetWarning(): TerminationLagWarning | undefined {
    if (!this.lastGreenCheckpoint || this.mutatedFilesSinceLastGreenTest.size === 0) {
      return undefined;
    }
    const warning: TerminationLagWarning = {
      code: "ECLOOP_TERMINATION_LAG_BUDGET",
      checkpointStep: this.lastGreenCheckpoint.step,
      checkpointHash: this.lastGreenCheckpoint.hash,
      checkpointCommand: this.lastGreenCheckpoint.command,
      trigger: "turn_budget",
      message: `[ECLoop Termination Lag] Tests previously passed at step ${this.lastGreenCheckpoint.step} (checkpoint ${this.lastGreenCheckpoint.hash.slice(0, 12)} via "${this.lastGreenCheckpoint.command}"), and the turn budget was reached with unverified edits (${[...this.mutatedFilesSinceLastGreenTest].sort().join(", ")}). Consider reverting to the green checkpoint instead of over-editing.`,
    };
    this.terminationLagWarnings.push(warning);
    return warning;
  }

  /** Checks final responses claiming passing tests or commit readiness when mutations are unverified. */
  evaluateCompletionClaim(responseText: string): string | undefined {
    if (this.mutatedFilesSinceLastGreenTest.size === 0) return undefined;
    if (!COMPLETION_CLAIM_REGEX.test(responseText)) return undefined;
    const unverified = [...this.mutatedFilesSinceLastGreenTest].sort().join(", ");
    const greenHint = this.lastGreenCheckpoint
      ? ` Tests previously passed at step ${this.lastGreenCheckpoint.step} (checkpoint ${this.lastGreenCheckpoint.hash.slice(0, 12)}); consider reverting to the green checkpoint or running tests before claiming completion.`
      : " Run the relevant workspace test command before claiming tests pass or readiness to commit.";
    return `[ECLoop completion check] Modified workspace file(s) have no passing test run since the latest edit: ${unverified}.${greenHint}`;
  }
}
