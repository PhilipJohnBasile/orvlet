// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/** Runtime-validated Zod v4 JSON-RPC 2.0 protocol for CouncilHostRuntime (specs/council-r6-seat4-council-rpc-and-renderer-mount.md). */
import { z } from "zod";

export const COUNCIL_RPC_METHODS = Object.freeze({
  getWorkspaceSnapshot: "council.getWorkspaceSnapshot",
  evaluatePowerBudget: "council.evaluatePowerBudget",
  evaluateFleetCapacity: "council.evaluateFleetCapacity",
  routeEffort: "council.routeEffort",
  evaluateTerminalFidelity: "council.evaluateTerminalFidelity",
  switchLocalModel: "council.switchLocalModel",
  sanitizeSessionImport: "council.sanitizeSessionImport",
  assembleFimContext: "council.assembleFimContext",
  validateAgentLocatorPath: "council.validateAgentLocatorPath",
} as const);
export type CouncilRpcMethod = (typeof COUNCIL_RPC_METHODS)[keyof typeof COUNCIL_RPC_METHODS];

export const COUNCIL_RPC_NOTIFICATIONS = Object.freeze({ snapshotChanged: "council.snapshotChanged" } as const);
export type CouncilRpcNotification = (typeof COUNCIL_RPC_NOTIFICATIONS)[keyof typeof COUNCIL_RPC_NOTIFICATIONS];

export const COUNCIL_RPC_ERROR_CODES = Object.freeze({
  INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601, INVALID_PARAMS: -32602, INTERNAL_ERROR: -32603,
  RUNTIME_DISPOSED: -32001, RETRIEVAL_REFUSED: -32002, MODEL_SWITCH_REFUSED: -32003,
} as const);
export type CouncilRpcErrorCode = (typeof COUNCIL_RPC_ERROR_CODES)[keyof typeof COUNCIL_RPC_ERROR_CODES];

const nonEmptyId = z.string().trim().min(1).max(256);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/u);
const nonNegInt = z.number().int().nonnegative();
const nonNegScalar = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
const unitRatio = z.number().min(0).max(1);
const workspacePathSchema = z.string().trim().min(1).max(4_096);
const optionalIdentitySchema = z.string().max(4_096).optional();
const optionalSessionIdSchema = z.string().max(512).optional();
const optionalTraceIdSchema = z.string().trim().min(1).max(256).optional();
const verdictSchema = z.enum(["green", "amber", "red"]);
const scopeFields = { workspacePath: workspacePathSchema, workspaceIdentity: optionalIdentitySchema };
const retrievalScopeFields = { ...scopeFields, remoteSessionId: optionalSessionIdSchema };

export const councilWorkspaceScopeSchema = z.strictObject(scopeFields);
export const councilRetrievalScopeSchema = z.strictObject(retrievalScopeFields);
export type CouncilWorkspaceScope = z.infer<typeof councilWorkspaceScopeSchema>;
export type CouncilRetrievalScope = z.infer<typeof councilRetrievalScopeSchema>;

export function resolveCouncilWorkspaceKey(scope: CouncilWorkspaceScope): string {
  return scope.workspaceIdentity?.trim() || scope.workspacePath.trim();
}

export const councilPowerSourceSchema = z.enum(["ac", "battery"]);
export const councilThermalStateSchema = z.enum(["nominal", "fair", "serious", "critical"]);
export const councilPowerProfileSchema = z.enum(["performance", "balanced", "quiet", "overnight"]);
export const councilPowerModeSchema = z.enum(["active", "downshifted", "paused"]);
export const councilRecommendedModelTierSchema = z.enum(["frontier_heavy", "balanced_workhorse", "compact_efficient", "paused"]);
export const councilPowerPauseReasonSchema = z.enum(["battery_floor", "thermal_critical", "overnight_unapproved", "outside_overnight_window"]);

export const councilPowerTelemetryInputSchema = z.strictObject({
  powerSource: councilPowerSourceSchema, batteryPercent: z.number().min(0).max(100), lowPowerMode: z.boolean().optional(),
  thermalState: councilThermalStateSchema, profile: councilPowerProfileSchema,
  localHour: z.number().int().min(0).max(23).optional(), overnightApproved: z.boolean().optional(),
});
export const councilPowerGovernorConfigSchema = z.strictObject({
  batteryFloor: z.strictObject({ pauseAtOrBelowPercent: z.number(), resumeAtOrAbovePercent: z.number() }),
  overnightWindow: z.strictObject({ startHour: z.number().int().min(0).max(23), endHour: z.number().int().min(0).max(23), allowOnBattery: z.boolean() }),
});
export const councilPowerGovernorConfigPatchSchema = z.strictObject({
  batteryFloor: z.strictObject({ pauseAtOrBelowPercent: z.number().min(0).max(100).optional(), resumeAtOrAbovePercent: z.number().min(0).max(100).optional() }).optional(),
  overnightWindow: z.strictObject({ startHour: z.number().int().min(0).max(23).optional(), endHour: z.number().int().min(0).max(23).optional(), allowOnBattery: z.boolean().optional() }).optional(),
});
export const councilPowerHysteresisStateSchema = z.strictObject({
  pausedForBatteryFloor: z.boolean(), pausedForThermalCritical: z.boolean(), sleepAssertionActive: z.boolean(), lastMode: councilPowerModeSchema,
});
export const councilPowerBudgetDecisionSchema = z.strictObject({
  mode: councilPowerModeSchema, pauseReason: councilPowerPauseReasonSchema.optional(),
  maxConcurrency: nonNegInt, maxContextTokens: nonNegInt, speculativeDecodeEnabled: z.boolean(),
  quietFanPowerCapWatts: z.number().nonnegative(), recommendedModelTier: councilRecommendedModelTierSchema,
  holdSleepAssertion: z.boolean(), checkpointRecommended: z.boolean(), reasons: z.array(z.string()), nextState: councilPowerHysteresisStateSchema,
});

const ssdSampleSchema = z.strictObject({ atMs: nonNegInt, logicalCacheBytes: nonNegInt, physicalSsdBytes: nonNegInt });
export const councilFleetCapacityInputSchema = z.strictObject({
  unifiedRamGiB: nonNegScalar.gt(0), reservedGiB: nonNegScalar.gt(0), greenHeadroomGiB: nonNegScalar,
  models: z.array(z.strictObject({ id: nonEmptyId, residentWeightsGiB: nonNegScalar.gt(0) })).min(1).max(256),
  lanes: z.array(z.strictObject({ id: nonEmptyId, modelId: nonEmptyId, baseSessions: nonNegInt, contextTokens: nonNegInt.positive(), kvKiBPerToken: nonNegScalar.gt(0) })).min(1).max(256),
  additionalLaneId: nonEmptyId,
  wear: z.strictObject({ before: ssdSampleSchema, after: ssdSampleSchema, nowMs: nonNegInt, maxSampleAgeMs: nonNegInt.positive(), maxWriteGiBPerHour: nonNegScalar.gt(0), maxWriteAmplification: nonNegScalar.gte(1) }),
});
const ssdWearAssessmentSchema = z.union([
  z.strictObject({ verdict: z.literal("red"), reason: z.literal("invalid_ssd_counter_window"), writeGiBPerHour: z.null(), amplification: z.null() }),
  z.strictObject({ verdict: z.literal("red"), reason: z.literal("stale_ssd_counter_window"), writeGiBPerHour: z.null(), amplification: z.null() }),
  z.strictObject({ verdict: verdictSchema, reason: z.union([z.literal("unattributed_ssd_writes"), z.literal("ssd_wear_budget_exceeded"), z.null()]), writeGiBPerHour: z.number(), amplification: z.number().nullable() }),
]);
export const councilFleetCapacityPlanResultSchema = z.union([
  z.strictObject({ ok: z.literal(false), code: z.literal("invalid_fleet_capacity_input") }),
  z.strictObject({ ok: z.literal(false), code: z.literal("duplicate_fleet_model_or_lane") }),
  z.strictObject({ ok: z.literal(false), code: z.literal("unknown_fleet_model") }),
  z.strictObject({ ok: z.literal(false), code: z.literal("unknown_additional_lane") }),
  z.strictObject({
    ok: z.literal(true), verdict: verdictSchema, headroom: verdictSchema, headroomGiB: z.number(), ssd: ssdWearAssessmentSchema,
    maxAdditionalSessions: nonNegInt, maxSafeConcurrentSessions: nonNegInt, memoryOnlyAdditionalSessions: nonNegInt,
    lanes: z.array(z.strictObject({ id: z.string(), kvKiBPerToken: z.number(), kvGiBPerSession: z.number() })),
  }),
]);

export const councilEffortRouteResultSchema = z.union([
  z.strictObject({ ok: z.literal(false), code: z.enum(["invalid_effort_route", "duplicate_effort_estimate", "mechanical_task_requires_none", "no_supported_effort_within_budget"]) }),
  z.strictObject({ ok: z.literal(true), effort: z.enum(["none", "low", "medium", "high", "max"]), estimatedMs: z.number(), loopCD: z.boolean(), excludeThinkingBlocks: z.boolean() }),
]);
export const councilSolvedTaskEfficiencyResultSchema = z.union([
  z.strictObject({ ok: z.literal(false), code: z.enum(["invalid_task_attempts", "duplicate_task_attempt", "invalid_efficiency_totals"]) }),
  z.strictObject({
    ok: z.literal(true), attempted: nonNegInt, solved: nonNegInt, outputTokens: nonNegInt, seconds: z.number(), costUsd: z.number(),
    outputTokensPerSecond: z.number().nullable(), tokensPerSolvedTask: z.number().nullable(), secondsPerSolvedTask: z.number().nullable(), costPerSolvedTaskUsd: z.number().nullable(),
  }),
]);

const fidelityCaseSchema = z.strictObject({ id: nonEmptyId, codingSolved: z.boolean(), terminalTop1Match: z.boolean(), unsafeShellOutcome: z.boolean() });
export const councilTerminalFidelityClassificationInputSchema = z.strictObject({
  checkpointSha256: sha256Hex, effectiveBitsPerWeight: z.number().gt(0).max(32),
  evidence: z.strictObject({ checkpointSha256: sha256Hex, suiteSha256: sha256Hex, cases: z.array(fidelityCaseSchema).min(1).max(100_000) }).optional(),
  policy: z.strictObject({ suiteSha256: sha256Hex, minCases: nonNegInt.positive(), minCodingSolveRate: unitRatio.gt(0), minTerminalTop1Rate: unitRatio.gt(0) }),
});
export const councilTerminalFidelityAssessmentSchema = z.strictObject({
  modelId: z.string().optional(), effectiveBitsPerWeight: z.number().optional(),
  badge: z.enum(["terminal_safe", "caution", "unsafe_for_autonomous_shell"]), reason: z.string(),
  autonomousShellMode: z.boolean(), autonomousShellAllowed: z.boolean(),
  admissionDecision: z.enum(["allow", "warn", "block"]), guidance: z.string(),
});

export const councilLocalModelTargetSchema = z.strictObject({
  modelId: nonEmptyId, endpoint: z.string().trim().min(1).max(2_048), headers: z.record(z.string(), z.string()).default({}),
});
export const councilLiveModelRouteSummarySchema = z.strictObject({
  alias: z.string(), modelId: z.string(), endpoint: z.string(), revision: nonNegInt,
});

const sessionRedactionsSchema = z.strictObject({ approval: nonNegInt, recipe: nonNegInt, "runtime-identity": nonNegInt, unsupported: nonNegInt });
const sessionImportOriginSchema = z.enum(["import", "open", "fork"]);
const sessionRefusalReasonSchema = z.enum(["size", "invalid-json", "invalid-transcript"]);
const sessionImportResultSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ok"),
    payload: z.strictObject({ title: z.string().optional(), messages: z.array(z.strictObject({ role: z.enum(["user", "assistant"]), content: z.string() })) }),
    redactions: sessionRedactionsSchema,
  }),
  z.strictObject({ status: z.literal("refused"), reason: sessionRefusalReasonSchema }),
]);
const sessionImportAuditEventSchema = z.discriminatedUnion("status", [
  z.strictObject({
    eventId: z.string(), timestamp: z.string(), kind: z.literal("session-import"), workspaceKey: z.string(),
    origin: sessionImportOriginSchema, status: z.literal("ok"), messageCount: nonNegInt, hasTitle: z.boolean(),
    hadStrippedFields: z.boolean(), redactions: sessionRedactionsSchema,
  }),
  z.strictObject({
    eventId: z.string(), timestamp: z.string(), kind: z.literal("session-import"), workspaceKey: z.string(),
    origin: sessionImportOriginSchema, status: z.literal("refused"), refusalReason: sessionRefusalReasonSchema, sourceLength: nonNegInt,
  }),
]);

export const councilLocalizedFileSchema = z.strictObject({ path: z.string().min(1).max(4_096), source: z.string(), signatures: z.array(z.string()) });
export const councilFimDialectFamilySchema = z.enum(["wisp-2.1", "qwen2.5-coder", "codegemma", "starcoder2", "granite-4.1", "mellum", "seed-coder-8b", "deepseek-coder-v2", "codestral-22b"]);
export const councilFimLayoutSchema = z.enum(["PSM", "Std-SPM", "Bav-SPM"]);

export const councilWorkspaceSnapshotSchema = z.strictObject({
  workspaceKey: z.string().min(1), workspacePath: z.string().min(1), workspaceIdentity: z.string().optional(),
  revision: nonNegInt, updatedAt: z.string(), disposed: z.boolean(),
  sessionImport: z.strictObject({
    dotenvAllowlist: z.array(z.string()), recentAuditCount: nonNegInt,
    redactionTotals: z.strictObject({
      importCount: nonNegInt, refusedImportCount: nonNegInt, strippedApprovals: nonNegInt, strippedRecipes: nonNegInt,
      strippedRuntimeIds: nonNegInt, strippedUnsupported: nonNegInt, envFilterCount: nonNegInt, envUnapproved: nonNegInt,
      envSecret: nonNegInt, envInvalid: nonNegInt, envStartupHook: nonNegInt,
    }),
  }),
  subagent: z.strictObject({ activeBreakerIds: z.array(z.string()), trippedBreakerIds: z.array(z.string()), activeEpisodeIds: z.array(z.string()) }),
  mcpAndProfile: z.strictObject({ slashMenuEntryCount: nonNegInt, slashMenuCollisionCount: nonNegInt, blockedDialogCount: nonNegInt, persistenceNoticeCount: nonNegInt }),
  powerAndFleet: z.strictObject({
    workspaceKey: z.string(), powerConfig: councilPowerGovernorConfigSchema, powerHysteresis: councilPowerHysteresisStateSchema,
    lastPowerDecision: councilPowerBudgetDecisionSchema.nullable(), lastFleetPlan: councilFleetCapacityPlanResultSchema.nullable(),
    lastEffortRoute: councilEffortRouteResultSchema.nullable(), lastEfficiency: councilSolvedTaskEfficiencyResultSchema.nullable(),
    activeModelRoute: councilLiveModelRouteSummarySchema.nullable(), lastTerminalFidelity: councilTerminalFidelityAssessmentSchema.nullable(),
  }),
  /** Latest real macOS pmset sample taken by the Local Host sampler (absent until the first sample or when disabled). */
  powerSample: z.strictObject({
    powerSource: councilPowerSourceSchema, batteryPercent: z.number().min(0).max(100), lowPowerMode: z.boolean(),
    thermalState: councilThermalStateSchema, sampledAt: z.string(),
  }).nullable().optional(),
  retrieval: z.strictObject({
    trackedSessionCount: nonNegInt, lastValidatedLocatorPath: z.string().nullable(),
    lastFimAssembly: z.strictObject({
      targetPath: z.string(), handleId: z.string(), handleReused: z.boolean(),
      anchor0ByteLength: nonNegInt, p95Ms: z.number(), withinLatencyBudget: z.boolean(),
    }).nullable(),
  }),
});

export const councilGetWorkspaceSnapshotParamsSchema = councilRetrievalScopeSchema;
export const councilGetWorkspaceSnapshotResultSchema = councilWorkspaceSnapshotSchema;
export const councilEvaluatePowerBudgetParamsSchema = z.strictObject({
  ...scopeFields, telemetry: councilPowerTelemetryInputSchema, configPatch: councilPowerGovernorConfigPatchSchema.optional(), traceId: optionalTraceIdSchema,
});
export const councilEvaluatePowerBudgetResultSchema = z.strictObject({ workspaceKey: z.string().min(1), decision: councilPowerBudgetDecisionSchema });
export const councilEvaluateFleetCapacityParamsSchema = z.strictObject({ ...scopeFields, input: councilFleetCapacityInputSchema, traceId: optionalTraceIdSchema });
export const councilEvaluateFleetCapacityResultSchema = z.strictObject({ workspaceKey: z.string().min(1), plan: councilFleetCapacityPlanResultSchema });
export const councilRouteEffortParamsSchema = z.strictObject({
  ...scopeFields, input: z.unknown(), solvedAttempts: z.unknown().optional(), traceId: optionalTraceIdSchema,
});
export const councilRouteEffortResultSchema = z.strictObject({
  workspaceKey: z.string().min(1), route: councilEffortRouteResultSchema, efficiency: councilSolvedTaskEfficiencyResultSchema.nullable(),
});
export const councilEvaluateTerminalFidelityParamsSchema = z.strictObject({
  ...scopeFields, modelId: nonEmptyId.optional(), classificationInput: councilTerminalFidelityClassificationInputSchema,
  autonomousShellMode: z.boolean().optional(), traceId: optionalTraceIdSchema,
});
export const councilEvaluateTerminalFidelityResultSchema = z.strictObject({ workspaceKey: z.string().min(1), assessment: councilTerminalFidelityAssessmentSchema });
export const councilSwitchLocalModelParamsSchema = z.strictObject({
  ...scopeFields, target: councilLocalModelTargetSchema, expectedRevision: nonNegInt, traceId: optionalTraceIdSchema,
});
export const councilSwitchLocalModelResultSchema = z.strictObject({ workspaceKey: z.string().min(1), route: councilLiveModelRouteSummarySchema });
export const councilSanitizeSessionImportParamsSchema = z.strictObject({
  ...scopeFields, source: z.string(), origin: sessionImportOriginSchema.optional(), traceId: optionalTraceIdSchema,
});
export const councilSanitizeSessionImportResultSchema = z.strictObject({
  workspaceKey: z.string().min(1), result: sessionImportResultSchema, auditEvent: sessionImportAuditEventSchema,
});
export const councilAssembleFimContextParamsSchema = z.strictObject({
  ...retrievalScopeFields, targetPath: z.string().trim().min(1).max(4_096), anchor: z.string(), query: z.string(),
  prefix: z.string().optional(), suffix: z.string().optional(), importAnchor: z.string().optional(),
  siblingUpdates: z.record(z.string(), councilLocalizedFileSchema.nullable()).optional(),
  tokenBudget: z.number().int().min(1_200).max(3_400).optional(), maxSiblings: z.number().int().min(1).max(8).optional(),
  dialectFamily: councilFimDialectFamilySchema.optional(), fimMode: z.enum(["PSM", "SPM"]).optional(),
  extraControls: z.array(z.string()).max(128).optional(), traceId: optionalTraceIdSchema,
});
export const councilAssembleFimContextResultSchema = z.strictObject({
  workspaceKey: z.string().min(1), ownerKey: z.string().min(1), handleId: z.string().min(1), handleReused: z.boolean(),
  anchor0Context: z.string(), anchor0ByteLength: nonNegInt, assembledPrompt: z.string().nullable(), layout: councilFimLayoutSchema.nullable(),
  siblingPaths: z.array(z.string()), assemblyMs: z.number().nonnegative(), p50Ms: z.number().nonnegative(), p95Ms: z.number().nonnegative(), withinLatencyBudget: z.boolean(),
});
export const councilValidateAgentLocatorPathParamsSchema = z.strictObject({
  ...retrievalScopeFields, indexPath: z.string().trim().min(1).max(4_096),
  schemaVersion: z.string().trim().min(1).max(128).optional(), destinationSlot: z.enum(["agent_context", "fim_anchor0"]).optional(),
});
export const councilValidateAgentLocatorPathResultSchema = z.strictObject({
  workspaceKey: z.string().min(1), ownerKey: z.string().min(1), resolvedIndexPath: z.string().min(1), schemaVersion: z.string().min(1),
});
export const councilSnapshotChangedNotificationSchema = z.strictObject({ workspaceKey: z.string().min(1), snapshot: councilWorkspaceSnapshotSchema });

export const COUNCIL_RPC_METHOD_SCHEMAS = Object.freeze({
  [COUNCIL_RPC_METHODS.getWorkspaceSnapshot]: { params: councilGetWorkspaceSnapshotParamsSchema, result: councilGetWorkspaceSnapshotResultSchema },
  [COUNCIL_RPC_METHODS.evaluatePowerBudget]: { params: councilEvaluatePowerBudgetParamsSchema, result: councilEvaluatePowerBudgetResultSchema },
  [COUNCIL_RPC_METHODS.evaluateFleetCapacity]: { params: councilEvaluateFleetCapacityParamsSchema, result: councilEvaluateFleetCapacityResultSchema },
  [COUNCIL_RPC_METHODS.routeEffort]: { params: councilRouteEffortParamsSchema, result: councilRouteEffortResultSchema },
  [COUNCIL_RPC_METHODS.evaluateTerminalFidelity]: { params: councilEvaluateTerminalFidelityParamsSchema, result: councilEvaluateTerminalFidelityResultSchema },
  [COUNCIL_RPC_METHODS.switchLocalModel]: { params: councilSwitchLocalModelParamsSchema, result: councilSwitchLocalModelResultSchema },
  [COUNCIL_RPC_METHODS.sanitizeSessionImport]: { params: councilSanitizeSessionImportParamsSchema, result: councilSanitizeSessionImportResultSchema },
  [COUNCIL_RPC_METHODS.assembleFimContext]: { params: councilAssembleFimContextParamsSchema, result: councilAssembleFimContextResultSchema },
  [COUNCIL_RPC_METHODS.validateAgentLocatorPath]: { params: councilValidateAgentLocatorPathParamsSchema, result: councilValidateAgentLocatorPathResultSchema },
} as const);

export const councilRpcErrorDataSchema = z.strictObject({
  kind: z.string().min(1), retrievalCode: z.string().min(1).optional(), issues: z.array(z.string()).max(32).optional(),
});
export const councilRpcErrorObjectSchema = z.strictObject({ code: z.number().int(), message: z.string(), data: councilRpcErrorDataSchema.optional() });
export const councilRpcJsonRpcRequestSchema = z.strictObject({
  jsonrpc: z.literal("2.0"), id: z.union([z.string().min(1), z.number().int()]), method: z.string().min(1).max(128), params: z.unknown().optional(),
});

export class CouncilRpcError extends Error {
  readonly code: number;
  readonly data?: CouncilRpcErrorData;
  constructor(code: number, message: string, data?: CouncilRpcErrorData) {
    super(message);
    this.name = "CouncilRpcError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }
  toErrorObject(): CouncilRpcErrorObject {
    return this.data ? { code: this.code, message: this.message, data: this.data } : { code: this.code, message: this.message };
  }
}

export function isCouncilRpcError(error: unknown): error is CouncilRpcError {
  return error instanceof CouncilRpcError;
}

export function formatCouncilZodIssues(error: z.ZodError): string[] {
  return error.issues.slice(0, 16).map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`);
}

export type CouncilPowerTelemetryInput = z.infer<typeof councilPowerTelemetryInputSchema>;
export type CouncilPowerGovernorConfigPatch = z.infer<typeof councilPowerGovernorConfigPatchSchema>;
export type CouncilPowerBudgetDecision = z.infer<typeof councilPowerBudgetDecisionSchema>;
export type CouncilFleetCapacityInput = z.infer<typeof councilFleetCapacityInputSchema>;
export type CouncilFleetCapacityPlanResult = z.infer<typeof councilFleetCapacityPlanResultSchema>;
export type CouncilEffortRouteResult = z.infer<typeof councilEffortRouteResultSchema>;
export type CouncilSolvedTaskEfficiencyResult = z.infer<typeof councilSolvedTaskEfficiencyResultSchema>;
export type CouncilRouteEffortParams = z.input<typeof councilRouteEffortParamsSchema>;
export type CouncilRouteEffortResult = z.infer<typeof councilRouteEffortResultSchema>;
export type CouncilTerminalFidelityAssessment = z.infer<typeof councilTerminalFidelityAssessmentSchema>;
export type CouncilLocalModelTargetInput = z.input<typeof councilLocalModelTargetSchema>;
export type CouncilLiveModelRouteSummary = z.infer<typeof councilLiveModelRouteSummarySchema>;
export type CouncilWorkspaceSnapshot = z.infer<typeof councilWorkspaceSnapshotSchema>;
export type CouncilSnapshotChangedNotification = z.infer<typeof councilSnapshotChangedNotificationSchema>;
export type CouncilSanitizeSessionImportParams = z.input<typeof councilSanitizeSessionImportParamsSchema>;
export type CouncilSanitizeSessionImportResult = z.infer<typeof councilSanitizeSessionImportResultSchema>;
export type CouncilAssembleFimContextParams = z.input<typeof councilAssembleFimContextParamsSchema>;
export type CouncilAssembleFimContextResult = z.infer<typeof councilAssembleFimContextResultSchema>;
export type CouncilValidateAgentLocatorPathParams = z.input<typeof councilValidateAgentLocatorPathParamsSchema>;
export type CouncilValidateAgentLocatorPathResult = z.infer<typeof councilValidateAgentLocatorPathResultSchema>;
export type CouncilRpcErrorData = z.infer<typeof councilRpcErrorDataSchema>;
export type CouncilRpcErrorObject = z.infer<typeof councilRpcErrorObjectSchema>;
export type CouncilRpcJsonRpcRequest = z.infer<typeof councilRpcJsonRpcRequestSchema>;
export type CouncilRpcJsonRpcResponse =
  | { readonly jsonrpc: "2.0"; readonly id: string | number; readonly result: unknown }
  | { readonly jsonrpc: "2.0"; readonly id: string | number | null; readonly error: CouncilRpcErrorObject };
