// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Explicit Markdown state-file fresh-session handoff coordinator
 * (specs/compact-prompt-profiles-and-state-handoff.md, ledger row #3280).
 *
 * Writes human-editable `.md` handoff briefs with 0600 permissions inside a confined workspace or
 * task storage root, reads back user edits, and prepares/launches linked fresh-context
 * continuation turns without lossy auto-compaction.
 */
import { chmod, lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { resolveWorkspaceKey, type TraceId } from "@orvlet/shared";
import {
  STATE_FILE_HANDOFF_LIMITS,
  buildFreshSessionContinuationPrompt,
  buildStateFileHandoffBrief,
  parseStateFileHandoffMarkdown,
  serializeStateFileHandoffMarkdown,
  shouldTriggerStateFileHandoff,
  type StateFileHandoffBrief,
  type StateFileHandoffDraftInput,
  type StateFileHandoffThresholdEvaluation,
} from "@orvlet/shared/state-file-handoff";
import { createServiceLogger, type ServiceLogger } from "#src/logger/serviceLogger.js";
import {
  sliceContextAfterClearBoundary,
  type ClearBoundaryMessageEntry,
  type ClearBoundaryRunRecord,
  type ClearBoundarySliceResult,
} from "#src/context-transfer/clearLineageBoundary.js";

export const DEFAULT_HANDOFF_SUBDIR = join(".orvlet", "handoffs");
const SAFE_SLUG_CHARS = /[^a-zA-Z0-9._-]+/gu;

export class StateFileHandoffPathError extends Error {
  readonly code: "invalid-path" | "outside-root" | "symlink-rejected";

  constructor(code: "invalid-path" | "outside-root" | "symlink-rejected", message: string) {
    super(message);
    this.name = "StateFileHandoffPathError";
    this.code = code;
  }
}

export interface FreshSessionContinuationLaunchRequest {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly workspaceKey: string;
  readonly sourceTaskId: string;
  readonly handoffFilePath: string;
  readonly brief: StateFileHandoffBrief;
  readonly continuationPrompt: string;
  readonly freshContext: true;
  readonly traceId?: TraceId;
}

export interface FreshSessionContinuationLaunchResult {
  readonly continuationTaskId: string;
  readonly startedAt?: string;
}

export interface FreshSessionContinuationLauncher {
  launchFreshContinuation(
    request: FreshSessionContinuationLaunchRequest,
  ): Promise<FreshSessionContinuationLaunchResult>;
}

export interface StateFileHandoffWriteParams {
  readonly draft: StateFileHandoffDraftInput;
  readonly storageRoot?: string;
  readonly relativeFilePath?: string;
  readonly traceId?: TraceId;
}

export interface StateFileHandoffWriteResult {
  readonly brief: StateFileHandoffBrief;
  readonly workspaceKey: string;
  readonly filePath: string;
  readonly markdown: string;
}

export interface StateFileHandoffReadParams {
  readonly filePath: string;
  readonly storageRoot: string;
  readonly expectedWorkspaceKey?: string;
}

export interface StateFileHandoffReadResult {
  readonly brief: StateFileHandoffBrief;
  readonly filePath: string;
  readonly markdown: string;
}

export interface StateFileHandoffContinuationParams {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly storageRoot?: string;
  readonly draft?: StateFileHandoffDraftInput;
  readonly existingFilePath?: string;
  readonly relativeFilePath?: string;
  readonly userNote?: string;
  readonly traceId?: TraceId;
}

export interface StateFileHandoffContinuationResult {
  readonly brief: StateFileHandoffBrief;
  readonly workspaceKey: string;
  readonly filePath: string;
  readonly markdown: string;
  readonly continuationPrompt: string;
  readonly freshContext: true;
  readonly launched: boolean;
  readonly continuationTaskId?: string;
}

export interface StateFileHandoffThresholdParams extends StateFileHandoffContinuationParams {
  readonly enabled: boolean;
  readonly contextUsagePercent: number | null;
  readonly thresholdPercent?: number;
}

export interface StateFileHandoffThresholdResult {
  readonly evaluation: StateFileHandoffThresholdEvaluation;
  readonly continuation: StateFileHandoffContinuationResult | null;
}

function isInsideRoot(rootReal: string, candidate: string): boolean {
  const rel = relative(rootReal, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function defaultRelativeHandoffPath(brief: StateFileHandoffBrief): string {
  const stamp = brief.createdAt.replace(/[:.]/gu, "-").replace(/[^a-zA-Z0-9T-]/gu, "").slice(0, 20);
  const slug = (brief.sourceTaskId.trim().replace(SAFE_SLUG_CHARS, "-").replace(/^-+|-+$/gu, "") || "task").slice(0, 48);
  return join(DEFAULT_HANDOFF_SUBDIR, `${slug}-${stamp || "handoff"}.md`);
}

async function resolveConfinedTargetPath(storageRoot: string, targetPath: string): Promise<string> {
  if (!storageRoot || storageRoot.includes("\0")) {
    throw new StateFileHandoffPathError("invalid-path", "Storage root must be a valid non-empty path.");
  }
  if (!targetPath || targetPath.includes("\0")) {
    throw new StateFileHandoffPathError("invalid-path", "Handoff file path must be non-empty.");
  }
  const absRoot = resolve(storageRoot);
  await mkdir(absRoot, { recursive: true });
  const rootReal = await realpath(absRoot);
  const resolved = isAbsolute(targetPath) ? resolve(targetPath) : resolve(rootReal, targetPath);
  if (!isInsideRoot(rootReal, resolved)) {
    throw new StateFileHandoffPathError(
      "outside-root",
      "Handoff file path must remain inside the workspace or task storage root.",
    );
  }
  if (!resolved.toLowerCase().endsWith(".md")) {
    throw new StateFileHandoffPathError("invalid-path", "Handoff state files must use the .md extension.");
  }
  let cursor = rootReal;
  for (const part of relative(rootReal, resolved).split(sep).filter(Boolean)) {
    cursor = join(cursor, part);
    try {
      if ((await lstat(cursor)).isSymbolicLink()) {
        throw new StateFileHandoffPathError(
          "symlink-rejected",
          `Refusing to traverse symbolic link "${part}" in handoff path.`,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") break;
      throw error;
    }
  }
  return resolved;
}

/** Coordinates workspace-confined Markdown state-file handoffs and fresh-session continuations. */
export class StateFileHandoffService {
  private readonly logger: ServiceLogger;
  private readonly launcher?: FreshSessionContinuationLauncher;

  constructor(options?: { launcher?: FreshSessionContinuationLauncher; logger?: ServiceLogger }) {
    this.launcher = options?.launcher;
    this.logger = options?.logger ?? createServiceLogger("StateFileHandoff");
  }

  /** Validates and writes an editable Markdown handoff brief with 0600 file permissions. */
  async writeBrief(params: StateFileHandoffWriteParams): Promise<StateFileHandoffWriteResult> {
    const brief = buildStateFileHandoffBrief(params.draft);
    const markdown = serializeStateFileHandoffMarkdown(brief);
    if (Buffer.byteLength(markdown, "utf8") > STATE_FILE_HANDOFF_LIMITS.maxFileBytes) {
      throw new StateFileHandoffPathError(
        "invalid-path",
        `Serialized handoff brief exceeds ${STATE_FILE_HANDOFF_LIMITS.maxFileBytes} bytes.`,
      );
    }
    const storageRoot = params.storageRoot ?? params.draft.workspacePath;
    const relPath = params.relativeFilePath?.trim() || defaultRelativeHandoffPath(brief);
    const filePath = await resolveConfinedTargetPath(storageRoot, relPath);
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    const tempPath = join(dirname(filePath), `.${basename(filePath)}.${randomUUID()}.tmp`);
    try {
      await writeFile(tempPath, markdown, { encoding: "utf8", mode: 0o600 });
      await chmod(tempPath, 0o600);
      await rename(tempPath, filePath);
      await chmod(filePath, 0o600);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
    this.logger.info(params.traceId, "Wrote state-file handoff brief", {
      workspaceKey: brief.workspaceKey,
      sourceTaskId: brief.sourceTaskId,
      trigger: brief.trigger,
      fileName: basename(filePath),
    });
    return { brief, workspaceKey: brief.workspaceKey, filePath, markdown };
  }

  /** Reads and parses a confined, potentially user-edited Markdown handoff brief. */
  async readBrief(params: StateFileHandoffReadParams): Promise<StateFileHandoffReadResult> {
    const filePath = await resolveConfinedTargetPath(params.storageRoot, params.filePath);
    const markdown = await readFile(filePath, "utf8");
    const brief = parseStateFileHandoffMarkdown(markdown);
    if (params.expectedWorkspaceKey && brief.workspaceKey !== params.expectedWorkspaceKey) {
      throw new StateFileHandoffPathError(
        "outside-root",
        `Handoff brief belongs to workspace "${brief.workspaceKey}", not "${params.expectedWorkspaceKey}".`,
      );
    }
    return { brief, filePath, markdown };
  }

  /**
   * Executes an explicit `/handoff-file` or threshold-triggered handoff: writes or re-reads the
   * editable Markdown brief, formats the lossless continuation prompt, and launches a linked
   * fresh-context continuation turn when a launcher port is supplied.
   */
  async handoffToFreshSession(
    params: StateFileHandoffContinuationParams,
  ): Promise<StateFileHandoffContinuationResult> {
    const workspaceKey = resolveWorkspaceKey({
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity,
    });
    const storageRoot = params.storageRoot ?? params.workspacePath;
    const loaded = params.existingFilePath
      ? await this.readBrief({
          filePath: params.existingFilePath,
          storageRoot,
          expectedWorkspaceKey: workspaceKey,
        })
      : params.draft
        ? await this.writeBrief({
            draft: {
              ...params.draft,
              workspacePath: params.workspacePath,
              workspaceIdentity: params.workspaceIdentity,
            },
            storageRoot,
            relativeFilePath: params.relativeFilePath,
            traceId: params.traceId,
          })
        : null;
    if (!loaded) {
      throw new StateFileHandoffPathError(
        "invalid-path",
        "Either a handoff draft or an existingFilePath is required.",
      );
    }

    const continuationPrompt = buildFreshSessionContinuationPrompt({
      brief: loaded.brief,
      handoffFilePath: loaded.filePath,
      userNote: params.userNote,
    });
    if (!this.launcher) {
      return {
        brief: loaded.brief,
        workspaceKey,
        filePath: loaded.filePath,
        markdown: loaded.markdown,
        continuationPrompt,
        freshContext: true,
        launched: false,
      };
    }

    const launched = await this.launcher.launchFreshContinuation({
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity,
      workspaceKey,
      sourceTaskId: loaded.brief.sourceTaskId,
      handoffFilePath: loaded.filePath,
      brief: loaded.brief,
      continuationPrompt,
      freshContext: true,
      traceId: params.traceId,
    });
    this.logger.info(params.traceId, "Launched fresh-context state-file continuation", {
      workspaceKey,
      sourceTaskId: loaded.brief.sourceTaskId,
      continuationTaskId: launched.continuationTaskId,
      fileName: basename(loaded.filePath),
    });
    return {
      brief: loaded.brief,
      workspaceKey,
      filePath: loaded.filePath,
      markdown: loaded.markdown,
      continuationPrompt,
      freshContext: true,
      launched: true,
      continuationTaskId: launched.continuationTaskId,
    };
  }

  /** Slices source transcript entries strictly after any `/clear` boundary before drafting a handoff brief. */
  sliceTranscriptForHandoff<T extends ClearBoundaryMessageEntry>(
    entries: readonly T[],
    options?: { readonly runs?: readonly ClearBoundaryRunRecord[]; readonly freshContext?: boolean },
  ): ClearBoundarySliceResult<T> {
    return sliceContextAfterClearBoundary(entries, {
      ...(options?.runs ? { runs: options.runs } : {}),
      ...(options?.freshContext !== undefined ? { freshContext: options.freshContext } : {}),
      excludeScheduledFresh: true,
    });
  }

  /** Evaluates the opt-in context threshold and runs a state-file handoff only when reached. */
  async maybeHandoffOnThreshold(
    params: StateFileHandoffThresholdParams,
  ): Promise<StateFileHandoffThresholdResult> {
    const evaluation = shouldTriggerStateFileHandoff({
      enabled: params.enabled,
      contextUsagePercent: params.contextUsagePercent,
      thresholdPercent: params.thresholdPercent,
    });
    if (!evaluation.shouldTrigger) return { evaluation, continuation: null };
    const draft = params.draft
      ? {
          ...params.draft,
          trigger: "context-threshold" as const,
          ...(params.contextUsagePercent !== null
            ? { contextUsagePercent: params.contextUsagePercent }
            : {}),
        }
      : undefined;
    return { evaluation, continuation: await this.handoffToFreshSession({ ...params, draft }) };
  }
}

export function createStateFileHandoffService(options?: {
  launcher?: FreshSessionContinuationLauncher;
  logger?: ServiceLogger;
}): StateFileHandoffService {
  return new StateFileHandoffService(options);
}
