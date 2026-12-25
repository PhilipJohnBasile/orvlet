// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * MCP skill, PreSkillShellCommand hook, OSC 7577, notice/dialog, and engine-profile
 * runtime service (specs/council-r2-wave-b3-service-wiring.md, rows #3400, #3401, #3396).
 */
import { resolveWorkspaceKey, type TraceId } from "@orvlet/shared";
import {
  DEFAULT_FIFO_READ_TIMEOUT_MS,
  dispatchPreSkillShellCommandHooks,
  emitSessionPersistenceNotice,
  parseMcpSkillIdentifier,
  readFileOrFifoWithTimeout,
  resolveSlashMenuSkills,
  type BoundedReadOptions,
  type LocalSkillDescriptor,
  type McpSkillDescriptor,
  type PreSkillShellCommandInput,
  type PreSkillShellCommandResult,
  type PreSkillShellHookRegistration,
  type SessionPersistenceNotice,
  type SessionPersistenceNoticeInput,
  type SlashMenuResolution,
} from "@orvlet/shared/cli-and-ops/mcp-skill-and-hooks";
import {
  classifyTranscriptNotice,
  createBlockedDialogDescriptor,
  migrateNoticePreferences,
  parseOsc7577Resume,
  scrubOsc7577TokenEnv,
  serializeOsc7577Resume,
  validateAndNormalizeClassifyResult,
  type BlockedDialogDescriptor,
  type BlockedDialogDescriptorInput,
  type FourWayNoticePreferences,
  type NormalizedModelsClassifyResponse,
  type Osc7577ResumePayload,
  type TranscriptNoticeInput,
  type TranscriptNoticeSeverity,
} from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";
import {
  resolveEngineProfile,
  verifyEngineProfileReceipt,
  type EngineProfileReceipt,
  type EngineProfileResolutionRequest,
  type EngineProfileResolutionResult,
} from "@orvlet/shared/cli-and-ops/engine-profile-router";
import { createServiceDescriptor } from "#src/descriptors.js";
import { createServiceLogger, type ServiceLogger } from "#src/logger/serviceLogger.js";
import type { WorkspaceScope } from "./sessionImportGuardService.js";

const DEFAULT_MAX_EVENTS = 250;

export interface RegisterSlashMenuSkillsParams extends WorkspaceScope {
  readonly localSkills: readonly LocalSkillDescriptor[];
  readonly mcpSkills: readonly McpSkillDescriptor[];
  readonly traceId?: TraceId;
}

export interface WorkspaceNoticeEvent {
  readonly workspaceKey: string;
  readonly severity: TranscriptNoticeSeverity;
  readonly input: TranscriptNoticeInput;
}

export interface WorkspaceBlockedDialogEvent {
  readonly workspaceKey: string;
  readonly descriptor: BlockedDialogDescriptor;
}

export interface IMcpSkillAndProfileService {
  registerSlashMenuSkills(params: RegisterSlashMenuSkillsParams): Promise<SlashMenuResolution>;
  getSlashMenu(scope: WorkspaceScope): Promise<SlashMenuResolution>;
  parseSkillIdentifier(raw: string): ReturnType<typeof parseMcpSkillIdentifier>;
  registerPreSkillHook(hook: PreSkillShellHookRegistration): Promise<void>;
  unregisterPreSkillHook(hookId: string): Promise<boolean>;
  evaluatePreSkillShellCommand(
    input: PreSkillShellCommandInput,
    extraHooks?: readonly PreSkillShellHookRegistration[],
    defaultTimeoutMs?: number,
    traceId?: TraceId,
  ): Promise<PreSkillShellCommandResult>;
  readBoundedPipeOrFile(filePath: string, options?: BoundedReadOptions): Promise<string>;
  emitPersistenceNotice(
    input: SessionPersistenceNoticeInput,
    traceId?: TraceId,
  ): Promise<SessionPersistenceNotice>;

  encodeOsc7577Resume(payload: Osc7577ResumePayload, terminator?: "st" | "bel"): string;
  decodeOsc7577Resume(sequence: string): Osc7577ResumePayload | null;
  scrubChildProcessOsc7577Env(
    env: Readonly<Record<string, string | undefined>>,
  ): Record<string, string | undefined>;
  normalizeModelClassification(
    rawRequest: unknown,
    rawResponse: unknown,
  ): NormalizedModelsClassifyResponse;
  classifyAndEmitNotice(
    scope: WorkspaceScope,
    input: TranscriptNoticeInput,
  ): Promise<WorkspaceNoticeEvent>;
  migrateLegacyNoticePreferences(
    legacy: Parameters<typeof migrateNoticePreferences>[0],
  ): FourWayNoticePreferences;
  emitBlockedDialog(
    scope: WorkspaceScope,
    descriptor: BlockedDialogDescriptorInput,
    traceId?: TraceId,
  ): Promise<WorkspaceBlockedDialogEvent>;
  listPersistenceNotices(): readonly SessionPersistenceNotice[];
  listBlockedDialogs(scope?: WorkspaceScope): readonly WorkspaceBlockedDialogEvent[];

  resolveProfile(
    request: EngineProfileResolutionRequest,
    traceId?: TraceId,
  ): Promise<EngineProfileResolutionResult>;
  verifyProfileReceipt(
    receipt: unknown,
    signingSecret?: string,
  ): { readonly valid: true; readonly receipt: EngineProfileReceipt } | { readonly valid: false; readonly reason: string };
}

export const IMcpSkillAndProfileService = createServiceDescriptor<IMcpSkillAndProfileService>(
  "council:mcp-skill-and-profile",
);

export interface McpSkillAndProfileServiceOptions {
  readonly initialHooks?: readonly PreSkillShellHookRegistration[];
  readonly defaultHookTimeoutMs?: number;
  readonly maxHistoryEntries?: number;
  readonly onPersistenceNotice?: (notice: SessionPersistenceNotice) => Promise<void> | void;
  readonly onTranscriptNotice?: (event: WorkspaceNoticeEvent) => Promise<void> | void;
  readonly onBlockedDialog?: (event: WorkspaceBlockedDialogEvent) => Promise<void> | void;
  readonly logger?: ServiceLogger;
}

export class McpSkillAndProfileService implements IMcpSkillAndProfileService {
  private readonly slashMenus = new Map<string, SlashMenuResolution>();
  private readonly hooks = new Map<string, PreSkillShellHookRegistration>();
  private readonly persistenceNotices: SessionPersistenceNotice[] = [];
  private readonly blockedDialogs: WorkspaceBlockedDialogEvent[] = [];
  private readonly defaultHookTimeoutMs: number;
  private readonly maxHistoryEntries: number;
  private readonly onPersistenceNotice: McpSkillAndProfileServiceOptions["onPersistenceNotice"];
  private readonly onTranscriptNotice: McpSkillAndProfileServiceOptions["onTranscriptNotice"];
  private readonly onBlockedDialog: McpSkillAndProfileServiceOptions["onBlockedDialog"];
  private readonly logger: ServiceLogger;

  constructor(options: McpSkillAndProfileServiceOptions = {}) {
    this.defaultHookTimeoutMs = Math.max(1, options.defaultHookTimeoutMs ?? 2_000);
    this.maxHistoryEntries = Math.max(1, options.maxHistoryEntries ?? DEFAULT_MAX_EVENTS);
    this.onPersistenceNotice = options.onPersistenceNotice;
    this.onTranscriptNotice = options.onTranscriptNotice;
    this.onBlockedDialog = options.onBlockedDialog;
    this.logger = options.logger ?? createServiceLogger("McpSkillAndProfileService");
    for (const hook of options.initialHooks ?? []) {
      this.hooks.set(hook.id, hook);
    }
  }

  async registerSlashMenuSkills(
    params: RegisterSlashMenuSkillsParams,
  ): Promise<SlashMenuResolution> {
    const workspaceKey = resolveWorkspaceKey(params);
    const resolution = resolveSlashMenuSkills(params.localSkills, params.mcpSkills);
    this.slashMenus.set(workspaceKey, resolution);
    if (resolution.collisions.length > 0) {
      this.logger.warn(
        params.traceId,
        `Quarantined ${resolution.collisions.length} skill collision(s) for workspace '${workspaceKey}'`,
      );
    }
    return resolution;
  }

  async getSlashMenu(scope: WorkspaceScope): Promise<SlashMenuResolution> {
    return this.slashMenus.get(resolveWorkspaceKey(scope)) ?? { entries: [], collisions: [] };
  }

  parseSkillIdentifier(raw: string): ReturnType<typeof parseMcpSkillIdentifier> {
    return parseMcpSkillIdentifier(raw);
  }

  async registerPreSkillHook(hook: PreSkillShellHookRegistration): Promise<void> {
    if (!hook.id.trim()) throw new Error("PreSkillShellCommand hook id must be non-empty.");
    this.hooks.set(hook.id, hook);
  }

  async unregisterPreSkillHook(hookId: string): Promise<boolean> {
    return this.hooks.delete(hookId);
  }

  async evaluatePreSkillShellCommand(
    input: PreSkillShellCommandInput,
    extraHooks: readonly PreSkillShellHookRegistration[] = [],
    defaultTimeoutMs = this.defaultHookTimeoutMs,
    traceId?: TraceId,
  ): Promise<PreSkillShellCommandResult> {
    const combinedHooks = [...this.hooks.values(), ...extraHooks];
    const result = await dispatchPreSkillShellCommandHooks(input, combinedHooks, defaultTimeoutMs);
    if (!result.allowed) {
      this.logger.warn(
        traceId,
        `PreSkillShellCommand denied for skill '${input.skillId}': ${result.reason}`,
      );
    }
    return result;
  }

  async readBoundedPipeOrFile(
    filePath: string,
    options: BoundedReadOptions = {},
  ): Promise<string> {
    return readFileOrFifoWithTimeout(filePath, {
      ...options,
      timeoutMs: options.timeoutMs ?? DEFAULT_FIFO_READ_TIMEOUT_MS,
    });
  }

  async emitPersistenceNotice(
    input: SessionPersistenceNoticeInput,
    traceId?: TraceId,
  ): Promise<SessionPersistenceNotice> {
    const notice = emitSessionPersistenceNotice(input);
    this.persistenceNotices.push(notice);
    if (this.persistenceNotices.length > this.maxHistoryEntries) {
      this.persistenceNotices.splice(0, this.persistenceNotices.length - this.maxHistoryEntries);
    }
    this.logger.warn(traceId, notice.summary);
    await this.onPersistenceNotice?.(notice);
    return notice;
  }

  encodeOsc7577Resume(payload: Osc7577ResumePayload, terminator: "st" | "bel" = "st"): string {
    return serializeOsc7577Resume(payload, terminator);
  }

  decodeOsc7577Resume(sequence: string): Osc7577ResumePayload | null {
    return parseOsc7577Resume(sequence);
  }

  scrubChildProcessOsc7577Env(
    env: Readonly<Record<string, string | undefined>>,
  ): Record<string, string | undefined> {
    return scrubOsc7577TokenEnv(env);
  }

  normalizeModelClassification(
    rawRequest: unknown,
    rawResponse: unknown,
  ): NormalizedModelsClassifyResponse {
    return validateAndNormalizeClassifyResult(rawRequest, rawResponse);
  }

  async classifyAndEmitNotice(
    scope: WorkspaceScope,
    input: TranscriptNoticeInput,
  ): Promise<WorkspaceNoticeEvent> {
    const event: WorkspaceNoticeEvent = {
      workspaceKey: resolveWorkspaceKey(scope),
      severity: classifyTranscriptNotice(input),
      input,
    };
    await this.onTranscriptNotice?.(event);
    return event;
  }

  migrateLegacyNoticePreferences(
    legacy: Parameters<typeof migrateNoticePreferences>[0],
  ): FourWayNoticePreferences {
    return migrateNoticePreferences(legacy);
  }

  async emitBlockedDialog(
    scope: WorkspaceScope,
    descriptor: BlockedDialogDescriptorInput,
    traceId?: TraceId,
  ): Promise<WorkspaceBlockedDialogEvent> {
    const validated = createBlockedDialogDescriptor(descriptor);
    const event: WorkspaceBlockedDialogEvent = {
      workspaceKey: resolveWorkspaceKey(scope),
      descriptor: validated,
    };
    this.blockedDialogs.push(event);
    if (this.blockedDialogs.length > this.maxHistoryEntries) {
      this.blockedDialogs.splice(0, this.blockedDialogs.length - this.maxHistoryEntries);
    }
    this.logger.info(
      traceId,
      `Blocked dialog emitted for workspace '${event.workspaceKey}' (blockedKind=${validated.blockedKind})`,
    );
    await this.onBlockedDialog?.(event);
    return event;
  }

  listPersistenceNotices(): readonly SessionPersistenceNotice[] {
    return [...this.persistenceNotices];
  }

  listBlockedDialogs(scope?: WorkspaceScope): readonly WorkspaceBlockedDialogEvent[] {
    if (!scope) return [...this.blockedDialogs];
    const workspaceKey = resolveWorkspaceKey(scope);
    return this.blockedDialogs.filter((entry) => entry.workspaceKey === workspaceKey);
  }

  async resolveProfile(
    request: EngineProfileResolutionRequest,
    traceId?: TraceId,
  ): Promise<EngineProfileResolutionResult> {
    const result = resolveEngineProfile(request);
    if (result.ok) {
      this.logger.info(
        traceId,
        `Resolved engine profile '${result.profile}' for workload '${request.workload}' (auto=${result.receipt.autoSelected})`,
      );
    } else {
      this.logger.warn(
        traceId,
        `Engine profile resolution refused (${result.code}) for workload '${request.workload}'`,
      );
    }
    return result;
  }

  verifyProfileReceipt(
    receipt: unknown,
    signingSecret?: string,
  ): { readonly valid: true; readonly receipt: EngineProfileReceipt } | { readonly valid: false; readonly reason: string } {
    return verifyEngineProfileReceipt(receipt, signingSecret);
  }
}

export function createMcpSkillAndProfileService(
  options: McpSkillAndProfileServiceOptions = {},
): McpSkillAndProfileService {
  return new McpSkillAndProfileService(options);
}
