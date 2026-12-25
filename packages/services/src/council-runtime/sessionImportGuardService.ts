// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Local Host session-import hardening & child-spawn dotenv guard service
 * (specs/council-r2-wave-b3-service-wiring.md, ledger row #3403).
 *
 * Wraps `@orvlet/shared/session-import-hardening` into a stateful Local Host service owning
 * workspace-keyed project dotenv allowlists and non-secret import/environment audit events.
 */
import { randomUUID } from "node:crypto";
import { resolveWorkspaceKey, type TraceId } from "@orvlet/shared";
import {
  buildDesktopSpawnEnvironment,
  sanitizeExternalSession,
  type DesktopEnvironmentResult,
  type SessionImportResult,
} from "@orvlet/shared/session-import-hardening";
import { createServiceDescriptor } from "#src/descriptors.js";
import { createServiceLogger, type ServiceLogger } from "#src/logger/serviceLogger.js";

const DEFAULT_MAX_AUDIT_EVENTS = 500;
const SCRUBBED_DOTENV_SECRET_KEY = /(?:KEY|TOKEN|SECRET|PASS(?:WORD|WD|PHRASE)?|CREDENTIAL|AUTH|COOKIE|DATABASE_URL|DSN)/i;

export interface WorkspaceScope {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
}

export type SessionImportOrigin = "import" | "open" | "fork";

export type SessionImportAuditEvent =
  | {
      readonly eventId: string;
      readonly timestamp: string;
      readonly kind: "session-import";
      readonly workspaceKey: string;
      readonly origin: SessionImportOrigin;
      readonly status: "ok";
      readonly messageCount: number;
      readonly hasTitle: boolean;
      readonly hadStrippedFields: boolean;
      readonly redactions: {
        readonly approval: number;
        readonly recipe: number;
        readonly "runtime-identity": number;
        readonly unsupported: number;
      };
    }
  | {
      readonly eventId: string;
      readonly timestamp: string;
      readonly kind: "session-import";
      readonly workspaceKey: string;
      readonly origin: SessionImportOrigin;
      readonly status: "refused";
      readonly refusalReason: "size" | "invalid-json" | "invalid-transcript";
      readonly sourceLength: number;
    }
  | {
      readonly eventId: string;
      readonly timestamp: string;
      readonly kind: "spawn-env-filter";
      readonly workspaceKey: string;
      readonly forwardedKeyNames: readonly string[];
      readonly allowlistCount: number;
      readonly redactions: DesktopEnvironmentResult["redactions"];
    };

export interface ImportExternalSessionRequest extends WorkspaceScope {
  readonly source: string;
  readonly origin?: SessionImportOrigin;
  readonly traceId?: TraceId;
}

export interface ImportExternalSessionResponse {
  readonly workspaceKey: string;
  readonly result: SessionImportResult;
  readonly auditEvent: SessionImportAuditEvent;
}

export interface FilterChildSpawnEnvRequest extends WorkspaceScope {
  readonly trustedBase: Readonly<Record<string, string | undefined>>;
  readonly ambientDotenv: Readonly<Record<string, string | undefined>>;
  /** Optional explicit override; when omitted, uses the workspace's registered allowlist. */
  readonly allowedDotenvKeys?: readonly string[];
  readonly traceId?: TraceId;
}

export interface FilterChildSpawnEnvResponse {
  readonly workspaceKey: string;
  readonly allowedKeysUsed: readonly string[];
  readonly env: Record<string, string>;
  readonly redactions: DesktopEnvironmentResult["redactions"];
  readonly auditEvent: SessionImportAuditEvent;
}

export interface ScrubChildSpawnEnvRequest extends WorkspaceScope {
  readonly rawEnv: Readonly<Record<string, string | undefined>>;
  readonly trustedBaseKeys?: readonly string[];
  readonly allowedDotenvKeys?: readonly string[];
  readonly traceId?: TraceId;
}

export interface SessionImportRedactionTotals {
  readonly importCount: number;
  readonly refusedImportCount: number;
  readonly strippedApprovals: number;
  readonly strippedRecipes: number;
  readonly strippedRuntimeIds: number;
  readonly strippedUnsupported: number;
  readonly envFilterCount: number;
  readonly envUnapproved: number;
  readonly envSecret: number;
  readonly envInvalid: number;
  readonly envStartupHook: number;
}

export interface ISessionImportGuardService {
  setProjectDotenvAllowlist(params: WorkspaceScope & { readonly allowedKeys: readonly string[] }): Promise<readonly string[]>;
  getProjectDotenvAllowlist(scope: WorkspaceScope): Promise<readonly string[]>;
  importExternalSession(request: ImportExternalSessionRequest): Promise<ImportExternalSessionResponse>;
  filterChildSpawnEnvironment(request: FilterChildSpawnEnvRequest): Promise<FilterChildSpawnEnvResponse>;
  scrubChildSpawnEnvironment(request: ScrubChildSpawnEnvRequest): Promise<FilterChildSpawnEnvResponse>;
  listAuditEvents(scope?: WorkspaceScope): Promise<readonly SessionImportAuditEvent[]>;
  getRedactionTotals(scope?: WorkspaceScope): Promise<SessionImportRedactionTotals>;
}

export const ISessionImportGuardService = createServiceDescriptor<ISessionImportGuardService>(
  "council:session-import-guard",
);

export interface SessionImportGuardServiceOptions {
  readonly maxAuditEvents?: number;
  readonly initialAllowlists?: ReadonlyMap<string, readonly string[]> | Readonly<Record<string, readonly string[]>>;
  readonly onAuditEvent?: (event: SessionImportAuditEvent) => Promise<void> | void;
  readonly now?: () => Date;
  readonly logger?: ServiceLogger;
}

function normalizeAllowlistKeys(keys: readonly string[]): readonly string[] {
  const unique = new Set<string>();
  for (const key of keys) {
    const trimmed = key.trim();
    if (trimmed) unique.add(trimmed);
  }
  return Object.freeze([...unique]);
}

export class SessionImportGuardService implements ISessionImportGuardService {
  private readonly allowlists = new Map<string, readonly string[]>();
  private readonly auditEvents: SessionImportAuditEvent[] = [];
  private readonly maxAuditEvents: number;
  private readonly onAuditEvent: SessionImportGuardServiceOptions["onAuditEvent"];
  private readonly now: () => Date;
  private readonly logger: ServiceLogger;

  constructor(options: SessionImportGuardServiceOptions = {}) {
    this.maxAuditEvents = Math.max(1, options.maxAuditEvents ?? DEFAULT_MAX_AUDIT_EVENTS);
    this.onAuditEvent = options.onAuditEvent;
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? createServiceLogger("SessionImportGuardService");

    if (options.initialAllowlists) {
      const entries =
        options.initialAllowlists instanceof Map
          ? options.initialAllowlists.entries()
          : Object.entries(options.initialAllowlists);
      for (const [workspaceKey, keys] of entries) {
        if (workspaceKey.trim()) {
          this.allowlists.set(workspaceKey.trim(), normalizeAllowlistKeys(keys));
        }
      }
    }
  }

  async setProjectDotenvAllowlist(
    params: WorkspaceScope & { readonly allowedKeys: readonly string[] },
  ): Promise<readonly string[]> {
    const workspaceKey = resolveWorkspaceKey(params);
    const normalized = normalizeAllowlistKeys(params.allowedKeys);
    this.allowlists.set(workspaceKey, normalized);
    return normalized;
  }

  async getProjectDotenvAllowlist(scope: WorkspaceScope): Promise<readonly string[]> {
    const workspaceKey = resolveWorkspaceKey(scope);
    return this.allowlists.get(workspaceKey) ?? [];
  }

  async importExternalSession(
    request: ImportExternalSessionRequest,
  ): Promise<ImportExternalSessionResponse> {
    const workspaceKey = resolveWorkspaceKey(request);
    const origin: SessionImportOrigin = request.origin ?? "import";
    const result = sanitizeExternalSession(request.source);
    const timestamp = this.now().toISOString();
    const eventId = randomUUID();

    let auditEvent: SessionImportAuditEvent;
    if (result.status === "ok") {
      const { redactions, payload } = result;
      const hadStrippedFields =
        redactions.approval +
          redactions.recipe +
          redactions["runtime-identity"] +
          redactions.unsupported >
        0;
      auditEvent = {
        eventId,
        timestamp,
        kind: "session-import",
        workspaceKey,
        origin,
        status: "ok",
        messageCount: payload.messages.length,
        hasTitle: payload.title !== undefined,
        hadStrippedFields,
        redactions: { ...redactions },
      };
      this.logger.info(
        request.traceId,
        `External session ${origin} accepted for workspace '${workspaceKey}' (messages=${payload.messages.length}, stripped=${JSON.stringify(redactions)})`,
      );
    } else {
      auditEvent = {
        eventId,
        timestamp,
        kind: "session-import",
        workspaceKey,
        origin,
        status: "refused",
        refusalReason: result.reason,
        sourceLength: request.source.length,
      };
      this.logger.warn(
        request.traceId,
        `External session ${origin} refused for workspace '${workspaceKey}' (reason=${result.reason}, chars=${request.source.length})`,
      );
    }

    await this.recordAuditEvent(auditEvent, request.traceId);
    return { workspaceKey, result, auditEvent };
  }

  async filterChildSpawnEnvironment(
    request: FilterChildSpawnEnvRequest,
  ): Promise<FilterChildSpawnEnvResponse> {
    const workspaceKey = resolveWorkspaceKey(request);
    const registered = this.allowlists.get(workspaceKey) ?? [];
    const allowedKeysUsed =
      request.allowedDotenvKeys !== undefined
        ? normalizeAllowlistKeys(request.allowedDotenvKeys)
        : registered;

    const filtered = buildDesktopSpawnEnvironment(
      request.trustedBase,
      request.ambientDotenv,
      allowedKeysUsed,
    );

    const auditEvent: SessionImportAuditEvent = {
      eventId: randomUUID(),
      timestamp: this.now().toISOString(),
      kind: "spawn-env-filter",
      workspaceKey,
      forwardedKeyNames: Object.keys(filtered.env).sort(),
      allowlistCount: allowedKeysUsed.length,
      redactions: { ...filtered.redactions },
    };

    this.logger.info(
      request.traceId,
      `Filtered child spawn env for workspace '${workspaceKey}' (forwardedKeys=${auditEvent.forwardedKeyNames.length}, redactions=${JSON.stringify(filtered.redactions)})`,
    );

    await this.recordAuditEvent(auditEvent, request.traceId);
    return {
      workspaceKey,
      allowedKeysUsed,
      env: filtered.env,
      redactions: filtered.redactions,
      auditEvent,
    };
  }

  async scrubChildSpawnEnvironment(
    request: ScrubChildSpawnEnvRequest,
  ): Promise<FilterChildSpawnEnvResponse> {
    const trustedSet = new Set((request.trustedBaseKeys ?? []).map((key) => key.trim().toUpperCase()));
    const trustedBase: Record<string, string | undefined> = Object.create(null);
    const ambientDotenv: Record<string, string | undefined> = Object.create(null);
    for (const [key, value] of Object.entries(request.rawEnv)) {
      if (trustedSet.has(key.toUpperCase())) trustedBase[key] = value;
      else ambientDotenv[key] = value;
    }
    const baseAllowlist = request.allowedDotenvKeys ?? (await this.getProjectDotenvAllowlist(request));
    const safeAllowlist = baseAllowlist.filter((key) => !SCRUBBED_DOTENV_SECRET_KEY.test(key));
    return this.filterChildSpawnEnvironment({
      workspacePath: request.workspacePath,
      ...(request.workspaceIdentity !== undefined ? { workspaceIdentity: request.workspaceIdentity } : {}),
      trustedBase,
      ambientDotenv,
      allowedDotenvKeys: safeAllowlist,
      ...(request.traceId !== undefined ? { traceId: request.traceId } : {}),
    });
  }

  async listAuditEvents(scope?: WorkspaceScope): Promise<readonly SessionImportAuditEvent[]> {
    if (!scope) return [...this.auditEvents];
    const workspaceKey = resolveWorkspaceKey(scope);
    return this.auditEvents.filter((event) => event.workspaceKey === workspaceKey);
  }

  async getRedactionTotals(scope?: WorkspaceScope): Promise<SessionImportRedactionTotals> {
    const events = await this.listAuditEvents(scope);
    let importCount = 0;
    let refusedImportCount = 0;
    let strippedApprovals = 0;
    let strippedRecipes = 0;
    let strippedRuntimeIds = 0;
    let strippedUnsupported = 0;
    let envFilterCount = 0;
    let envUnapproved = 0;
    let envSecret = 0;
    let envInvalid = 0;
    let envStartupHook = 0;

    for (const event of events) {
      if (event.kind === "session-import") {
        importCount++;
        if (event.status === "refused") {
          refusedImportCount++;
        } else {
          strippedApprovals += event.redactions.approval;
          strippedRecipes += event.redactions.recipe;
          strippedRuntimeIds += event.redactions["runtime-identity"];
          strippedUnsupported += event.redactions.unsupported;
        }
      } else {
        envFilterCount++;
        envUnapproved += event.redactions.unapproved;
        envSecret += event.redactions.secret;
        envInvalid += event.redactions.invalid;
        envStartupHook += event.redactions.startupHook;
      }
    }

    return {
      importCount,
      refusedImportCount,
      strippedApprovals,
      strippedRecipes,
      strippedRuntimeIds,
      strippedUnsupported,
      envFilterCount,
      envUnapproved,
      envSecret,
      envInvalid,
      envStartupHook,
    };
  }

  private async recordAuditEvent(event: SessionImportAuditEvent, traceId?: TraceId): Promise<void> {
    this.auditEvents.push(event);
    if (this.auditEvents.length > this.maxAuditEvents) {
      this.auditEvents.splice(0, this.auditEvents.length - this.maxAuditEvents);
    }
    if (!this.onAuditEvent) return;
    try {
      await this.onAuditEvent(event);
    } catch (error) {
      this.logger.warn(
        traceId,
        `Audit sink failed for event ${event.eventId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export function createSessionImportGuardService(
  options: SessionImportGuardServiceOptions = {},
): SessionImportGuardService {
  return new SessionImportGuardService(options);
}
