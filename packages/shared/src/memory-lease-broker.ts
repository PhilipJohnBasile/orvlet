/**
 * Unified-memory lease broker (specs/unified-memory-lease-broker.md, ledger row 1628).
 *
 * Electron Main owns the broker: it time-shares Apple Silicon unified memory between the Orvlet
 * Engine and the external local engines the user enrolls. This module holds the runtime-validated
 * requests, the status Main reports to every window and the pure helpers both sides use. Nothing
 * here performs I/O.
 */
import { z } from "zod";

export const MEMORY_LEASE_ORVLET_ENGINE_ID = "orvlet-engine";
export const MEMORY_LEASE_HOLD_ENGINE_ID = "hold";
const GIB = 1024 ** 3;

/** Highest first. `hold` is the user's explicit Hold; nothing drains it. */
export const memoryLeasePrioritySchema = z.enum(["hold", "foreground", "interactive", "batch"]);
export type MemoryLeasePriority = z.infer<typeof memoryLeasePrioritySchema>;
/** Priorities a workload may ask for; only the Hold command creates `hold`. */
export const memoryLeaseRequestPrioritySchema = z.enum(["foreground", "interactive", "batch"]);
export type MemoryLeaseRequestPriority = z.infer<typeof memoryLeaseRequestPrioritySchema>;

/** Higher is stronger; an idle holder ranks 0, below every request. */
export function memoryLeasePriorityRank(priority: MemoryLeasePriority): number {
  switch (priority) {
    case "hold":
      return 4;
    case "foreground":
      return 3;
    case "interactive":
      return 2;
    case "batch":
      return 1;
  }
}

export const memoryLeaseRuntimeSchema = z.enum(["ollama", "lm-studio", "llama.cpp", "mlx-serve", "openai-compatible"]);
export type MemoryLeaseRuntime = z.infer<typeof memoryLeaseRuntimeSchema>;

/** The engine's own unload the broker may call. `none`: the broker can only wait for the engine. */
export const memoryLeaseUnloadMethodSchema = z.enum([
  "ollama-keep-alive",
  "lm-studio-unload",
  "llama-cpp-router-unload",
  "none",
]);
export type MemoryLeaseUnloadMethod = z.infer<typeof memoryLeaseUnloadMethodSchema>;

export function defaultMemoryLeaseUnloadMethod(runtime: MemoryLeaseRuntime): MemoryLeaseUnloadMethod {
  switch (runtime) {
    case "ollama":
    case "mlx-serve":
      return "ollama-keep-alive";
    case "lm-studio":
      return "lm-studio-unload";
    case "llama.cpp":
      return "llama-cpp-router-unload";
    case "openai-compatible":
      return "none";
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * A loopback base URL with an explicit port, normalized (`localhost` → `127.0.0.1`, no trailing
 * slash, no path, no credentials, no query). Undefined for anything else: the broker talks only
 * to loopback endpoints the user enrolled.
 */
/**
 * Set to "1" in an agent's environment by a Host whose engine bridge answers memory leases, so the
 * agent asks that Host before each request to a loopback provider (specs/unified-memory-lease-broker.md).
 */
export const MEMORY_LEASE_HOST_ENV = "ORVLET_HOST_MEMORY_LEASES";

export function normalizeMemoryLeaseBaseUrl(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password || url.search || url.hash) return undefined;
  if (!LOOPBACK_HOSTS.has(url.hostname)) return undefined;
  const host = url.hostname === "localhost" || url.hostname === "::1" ? "127.0.0.1" : url.hostname;
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.protocol}//${host}:${port}`;
}

/** The TCP port of a normalized loopback base URL. */
export function memoryLeaseBaseUrlPort(baseUrl: string): number | undefined {
  const normalized = normalizeMemoryLeaseBaseUrl(baseUrl);
  if (!normalized) return undefined;
  const port = Number(new URL(normalized).port);
  return Number.isInteger(port) && port > 0 && port < 65_536 ? port : undefined;
}

const loopbackBaseUrlSchema = z
  .string()
  .max(256)
  .transform((value, ctx) => {
    const normalized = normalizeMemoryLeaseBaseUrl(value);
    if (!normalized) {
      ctx.addIssue({ code: "custom", message: "Enter a loopback address with a port, such as http://127.0.0.1:11434." });
      return z.NEVER;
    }
    return normalized;
  });

/** A start command the user typed: an absolute executable and its arguments, no shell. */
export const memoryLeaseStartCommandSchema = z
  .array(z.string().min(1).max(1024))
  .min(1)
  .max(64)
  .refine((argv) => argv[0]!.startsWith("/"), { message: "The start command must begin with an absolute executable path." });

export const memoryLeaseEnrollmentSchema = z.strictObject({
  id: z.string().regex(/^ext-[0-9a-f]{12}$/u),
  label: z.string().trim().min(1).max(80),
  runtime: memoryLeaseRuntimeSchema,
  baseUrl: loopbackBaseUrlSchema,
  unloadMethod: memoryLeaseUnloadMethodSchema,
  startCommand: memoryLeaseStartCommandSchema.optional(),
  /** User order for the anti-ping-pong ranking: lower ranks first. */
  rank: z.number().int().min(0).max(1000),
  enrolledAt: z.number().int().nonnegative(),
});
export type MemoryLeaseEnrollment = z.infer<typeof memoryLeaseEnrollmentSchema>;

export const memoryLeaseEnrollRequestSchema = z.strictObject({
  label: z.string().trim().min(1).max(80),
  runtime: memoryLeaseRuntimeSchema,
  baseUrl: loopbackBaseUrlSchema,
  unloadMethod: memoryLeaseUnloadMethodSchema.optional(),
  startCommand: memoryLeaseStartCommandSchema.optional(),
});
export type MemoryLeaseEnrollRequest = z.input<typeof memoryLeaseEnrollRequestSchema>;

export const memoryLeaseUpdateEnrollmentRequestSchema = z.strictObject({
  id: z.string().regex(/^ext-[0-9a-f]{12}$/u),
  label: z.string().trim().min(1).max(80).optional(),
  unloadMethod: memoryLeaseUnloadMethodSchema.optional(),
  /** null removes the start command. */
  startCommand: memoryLeaseStartCommandSchema.nullable().optional(),
  rank: z.number().int().min(0).max(1000).optional(),
});
export type MemoryLeaseUpdateEnrollmentRequest = z.infer<typeof memoryLeaseUpdateEnrollmentRequestSchema>;

export const memoryLeaseSettingsSchema = z.strictObject({
  /** Memory kept free beyond each lease: a grant needs its size plus this much available. */
  headroomBytes: z.number().int().min(0).max(1024 * GIB),
  /** Two requests that would alternate a busy holder inside this window do not ping-pong. */
  pingPongWindowMs: z.number().int().min(0).max(600_000),
  /** A same-user process above this footprint without a lease is reported as an unleased holder. */
  unleasedThresholdBytes: z.number().int().min(256 * 1024 ** 2).max(1024 * GIB),
  /** External engines without an idle signal: how long after their last request a drain waits. */
  drainGraceMs: z.number().int().min(0).max(600_000),
  /** How long a drained holder has to free its memory before its lease is stuck. */
  releaseTimeoutMs: z.number().int().min(1_000).max(600_000),
  /** After a Main restart, how long nothing new is granted while leased engines are due back. */
  settleWindowMs: z.number().int().min(0).max(120_000),
  /** User order of the Orvlet Engine in the anti-ping-pong ranking (lower ranks first). */
  orvletEngineRank: z.number().int().min(0).max(1000),
});
export type MemoryLeaseSettings = z.infer<typeof memoryLeaseSettingsSchema>;

export const DEFAULT_MEMORY_LEASE_SETTINGS: MemoryLeaseSettings = {
  headroomBytes: 8 * GIB,
  pingPongWindowMs: 15_000,
  unleasedThresholdBytes: 8 * GIB,
  drainGraceMs: 15_000,
  releaseTimeoutMs: 60_000,
  settleWindowMs: 10_000,
  orvletEngineRank: 0,
};

export const memoryLeaseUpdateSettingsRequestSchema = memoryLeaseSettingsSchema.partial().strict();
export type MemoryLeaseUpdateSettingsRequest = z.infer<typeof memoryLeaseUpdateSettingsRequestSchema>;

export const memoryLeaseHoldRequestSchema = z.strictObject({
  label: z.string().trim().min(1).max(80),
  sizeBytes: z.number().int().min(0).max(1024 * GIB),
  /** The hold ends on its own after this long. */
  timeoutMs: z.number().int().min(10_000).max(24 * 3_600_000),
  /** Optional: the hold also ends when this same-user process exits. */
  pid: z.number().int().positive().optional(),
});
export type MemoryLeaseHoldRequest = z.infer<typeof memoryLeaseHoldRequestSchema>;

export const memoryLeaseReleaseRequestSchema = z.strictObject({ leaseId: z.string().uuid() });
export const memoryLeaseIdRequestSchema = z.strictObject({ id: z.string().regex(/^ext-[0-9a-f]{12}$/u) });

/** What a window Host sends before a model request (over the engine bridge, validated by Main). */
export const memoryLeaseHostRequestSchema = z.strictObject({
  engine: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("orvlet-engine") }),
    z.strictObject({ kind: z.literal("endpoint"), baseUrl: z.string().min(1).max(256) }),
  ]),
  model: z.string().min(1).max(2048),
  priority: memoryLeaseRequestPrioritySchema,
});
export type MemoryLeaseHostRequest = z.infer<typeof memoryLeaseHostRequestSchema>;

export const memoryLeaseHostResultSchema = z.strictObject({
  /**
   * `granted`: the lease is held; `not-enrolled`: the endpoint is not enrolled, the request runs as
   * before; `unprotected`: the broker could not decide, the request runs without a lease (Orvlet's
   * own engine still admits under its governor); `refused`: the request waited too long.
   */
  outcome: z.enum(["granted", "not-enrolled", "unprotected", "refused"]),
  leaseId: z.string().uuid().optional(),
  contested: z.boolean().optional(),
  reason: z.string().max(1024).optional(),
  waitedMs: z.number().int().nonnegative().optional(),
});
export type MemoryLeaseHostResult = z.infer<typeof memoryLeaseHostResultSchema>;

export type MemoryLeaseState = "active" | "draining" | "releasing" | "stuck";
export type MemoryLeaseSizeSource = "measured" | "engine-claim" | "estimate" | "requested";

export interface MemoryLeaseProcessIdentity {
  readonly pid: number;
  /** `ps -o lstart` text; PID plus start time is the identity, so a reused PID never inherits a lease. */
  readonly startTime: string;
  readonly name?: string;
}

export interface MemoryLeaseView {
  readonly id: string;
  readonly engineId: string;
  readonly engineLabel: string;
  readonly model: string;
  readonly priority: MemoryLeasePriority;
  readonly sizeBytes: number;
  readonly sizeSource: MemoryLeaseSizeSource;
  readonly state: MemoryLeaseState;
  readonly busy: boolean;
  readonly contested: boolean;
  readonly grantedAt: number;
  readonly lastUsedAt: number;
  readonly expiresAt?: number;
  readonly process?: MemoryLeaseProcessIdentity;
  readonly footprintBytes?: number;
  readonly reason?: string;
  readonly reattached?: boolean;
}

export interface MemoryLeaseWaiterView {
  readonly id: string;
  readonly engineId: string;
  readonly engineLabel: string;
  readonly model: string;
  readonly priority: MemoryLeasePriority;
  readonly sizeBytes: number;
  readonly requestedAt: number;
  readonly reason: string;
}

export interface MemoryLeaseUnleasedHolderView {
  readonly pid: number;
  readonly name: string;
  readonly footprintBytes: number;
  readonly firstSeenAt: number;
  readonly engineId?: string;
  readonly models?: readonly string[];
  /** `engine-claim`: a model the engine lists beside a leased one, sized by the engine's own report. */
  readonly measurement?: "phys_footprint" | "engine-claim";
}

export interface MemoryLeaseEngineView {
  readonly id: string;
  readonly label: string;
  readonly runtime: MemoryLeaseRuntime | "orvlet-engine";
  readonly baseUrl?: string;
  readonly unloadMethod: MemoryLeaseUnloadMethod | "orvlet-engine-unload";
  readonly hasStartCommand: boolean;
  /** Derived availability; the saved command and enrollment remain persisted. */
  readonly startCommandUnavailableReason?: string;
  /** Whether the broker started this engine's process from the user's start command (only then may it signal it). */
  readonly startedByOrvlet: boolean;
  readonly rank: number;
  readonly reachable?: boolean;
  readonly residentModels?: readonly string[];
  /** How the drain finds the engine's request boundary. */
  readonly boundary: "engine-turn" | "idle-signal" | "grace-period";
}

export const memoryLeaseEventTypeSchema = z.enum([
  "request",
  "wait",
  "grant",
  "drain",
  "unload",
  "signal",
  "release",
  "stuck",
  "unleased",
  "refusal",
  "unprotected",
  "hold",
  "reattach",
  "reattach-expired",
  "enroll",
  "unenroll",
  "settings",
  "engine-start",
]);
export type MemoryLeaseEventType = z.infer<typeof memoryLeaseEventTypeSchema>;

/** One line of the local event log. Redacted: never prompts, credentials or model content. */
export const memoryLeaseEventSchema = z.strictObject({
  seq: z.number().int().positive(),
  at: z.number().int().nonnegative(),
  type: memoryLeaseEventTypeSchema,
  leaseId: z.string().max(64).optional(),
  engineId: z.string().max(64).optional(),
  engineLabel: z.string().max(80).optional(),
  model: z.string().max(256).optional(),
  priority: memoryLeasePrioritySchema.optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  availableBytes: z.number().int().nonnegative().optional(),
  footprintBeforeBytes: z.number().int().nonnegative().optional(),
  footprintAfterBytes: z.number().int().nonnegative().optional(),
  unleasedBytes: z.number().int().nonnegative().optional(),
  /** Where a footprint came from: `phys_footprint` (measured) or the engine's own claim. */
  measurement: z.enum(["phys_footprint", "engine-claim", "none"]).optional(),
  pid: z.number().int().positive().optional(),
  processName: z.string().max(128).optional(),
  method: z.string().max(64).optional(),
  signal: z.enum(["SIGTERM", "SIGKILL"]).optional(),
  contested: z.boolean().optional(),
  reason: z.string().max(512).optional(),
  waitedMs: z.number().int().nonnegative().optional(),
});
export type MemoryLeaseEvent = z.infer<typeof memoryLeaseEventSchema>;

export interface MemoryLeaseCounts {
  readonly requests: number;
  readonly grants: number;
  readonly handoffs: number;
  readonly drains: number;
  readonly stuck: number;
  readonly refusals: number;
  readonly unprotected: number;
  readonly signals: number;
}

export interface MemoryLeaseStatus {
  readonly available: boolean;
  readonly settings: MemoryLeaseSettings;
  readonly engines: readonly MemoryLeaseEngineView[];
  readonly leases: readonly MemoryLeaseView[];
  readonly waiters: readonly MemoryLeaseWaiterView[];
  readonly unleased: readonly MemoryLeaseUnleasedHolderView[];
  readonly counts: MemoryLeaseCounts;
  readonly settlingUntil?: number;
  readonly memory?: {
    readonly sampledAt: number;
    readonly availableBytes: number;
    readonly totalBytes: number;
  };
  readonly recentEvents: readonly MemoryLeaseEvent[];
  /** Plain-English note about what the footprints measure. */
  readonly measurementNote: string;
  readonly error?: string;
}

export const MEMORY_LEASE_MEASUREMENT_NOTE =
  "Footprints are physical-footprint measurements (the Memory column of Activity Monitor), not GPU-only memory. " +
  "Apple Silicon has no per-process GPU memory counter, and other processes' Metal allocations are not visible.";

/** Bytes as a short English figure: 18.6 GB, 512 MB. */
export function formatMemoryLeaseBytes(bytes: number): string {
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(1)} GB`;
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}
