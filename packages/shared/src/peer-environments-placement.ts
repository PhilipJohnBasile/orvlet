/**
 * Peer environments (specs/peer-environments.md), part 2: placement, usage aggregation, routed source
 * control and the endpoint shapes a listener serves. Pure data and decisions.
 */
import { z } from "zod";
import type { EnvironmentScope, LinkAccessMode, LinkState } from "./peer-environments-core.js";

// ---------------------------------------------------------------------------------------------
// Placement (rows 3025, 3065)
// ---------------------------------------------------------------------------------------------

export const PLACEMENT_PREFERENCES = ["normal", "prefer", "less", "manual"] as const;
export type PlacementPreference = (typeof PLACEMENT_PREFERENCES)[number];

export interface PlacementCandidate {
  environmentId: string;
  preference: PlacementPreference;
  /** Fractions 0..1 of CPU load and memory in use; null when the machine did not report. */
  cpuLoad: number | null;
  memoryUsed: number | null;
  reachable: boolean;
}

/** A machine is full at or above this fraction of CPU or memory. */
export const PLACEMENT_FULL_AT = 0.9;

export type PlacementDecision =
  | { kind: "auto"; environmentId: string; reason: string }
  | { kind: "manual"; reason: string };

/**
 * Picks the machine for a new draft. Existing threads are never an input: this runs only for new drafts.
 * Resource data that is missing or a failed check degrades to manual, never a guess.
 */
export function choosePlacement(candidates: readonly PlacementCandidate[]): PlacementDecision {
  if (candidates.length < 2) return { kind: "manual", reason: "Auto-balance needs two or more connected environments." };
  const eligible = candidates.filter((candidate) => candidate.reachable && candidate.preference !== "manual");
  if (eligible.length === 0) return { kind: "manual", reason: "No machine is eligible for automatic placement." };
  if (eligible.some((candidate) => candidate.cpuLoad === null || candidate.memoryUsed === null)) {
    return { kind: "manual", reason: "A resource check failed, so choose a machine yourself." };
  }
  const open = eligible.filter(
    (candidate) => candidate.cpuLoad! < PLACEMENT_FULL_AT && candidate.memoryUsed! < PLACEMENT_FULL_AT,
  );
  if (open.length === 0) return { kind: "manual", reason: "Every eligible machine is full." };
  const tier = (preference: PlacementPreference) => (preference === "prefer" ? 0 : preference === "normal" ? 1 : 2);
  const bestTier = Math.min(...open.map((candidate) => tier(candidate.preference)));
  const pool = open.filter((candidate) => tier(candidate.preference) === bestTier);
  const load = (candidate: PlacementCandidate) => Math.max(candidate.cpuLoad!, candidate.memoryUsed!);
  const chosen = [...pool].sort((a, b) => load(a) - load(b) || a.environmentId.localeCompare(b.environmentId))[0]!;
  return {
    kind: "auto",
    environmentId: chosen.environmentId,
    reason: `${chosen.preference === "prefer" ? "Preferred machine" : "Lowest load"} (${Math.round(load(chosen) * 100)}% busy).`,
  };
}

/** The per-draft choice stays put once made; a manual override replaces it. */
export function keepDraftPlacement(
  existing: { environmentId: string; source: "auto" | "manual" } | null,
  fresh: PlacementDecision,
  stillEligible: (environmentId: string) => boolean,
): { environmentId: string; source: "auto" | "manual" } | null {
  if (existing && stillEligible(existing.environmentId)) return existing;
  return fresh.kind === "auto" ? { environmentId: fresh.environmentId, source: "auto" } : null;
}

// ---------------------------------------------------------------------------------------------
// Usage aggregation (row 3068)
// ---------------------------------------------------------------------------------------------

export interface EnvironmentUsageReport {
  environmentId: string;
  name: string;
  /** "ready" when the reader produced totals; "scanning" while it runs; "unavailable" otherwise. */
  status: "ready" | "scanning" | "unavailable";
  tokens?: number;
  costUsd?: number;
  /** Shared history directories this environment reads, so a shared account counts once. */
  historyKey?: string;
  notice?: string;
}

export interface AggregatedUsage {
  tokens: number;
  costUsd: number;
  scanning: string[];
  notices: Array<{ environmentId: string; notice: string }>;
  /** False when any selected environment has no total: the figure would be partial. */
  complete: boolean;
  counted: string[];
}

/** Sums totals for the selected environments; never estimates a missing one. */
export function aggregateUsage(
  reports: readonly EnvironmentUsageReport[],
  selectedIds: ReadonlySet<string> | null,
): AggregatedUsage {
  const result: AggregatedUsage = { tokens: 0, costUsd: 0, scanning: [], notices: [], complete: true, counted: [] };
  const seenHistories = new Set<string>();
  for (const report of reports) {
    if (selectedIds && !selectedIds.has(report.environmentId)) continue;
    if (report.status === "scanning") {
      result.scanning.push(report.environmentId);
      result.complete = false;
      continue;
    }
    if (report.status === "unavailable" || report.tokens === undefined || report.costUsd === undefined) {
      result.notices.push({
        environmentId: report.environmentId,
        notice: report.notice ?? `${report.name} could not read its usage history.`,
      });
      result.complete = false;
      continue;
    }
    if (report.historyKey) {
      if (seenHistories.has(report.historyKey)) continue;
      seenHistories.add(report.historyKey);
    }
    result.tokens += report.tokens;
    result.costUsd += report.costUsd;
    result.counted.push(report.environmentId);
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Source-control routing (row 3052)
// ---------------------------------------------------------------------------------------------

export const SOURCE_CONTROL_SHARE_LEVELS = ["off", "read", "act"] as const;
export type SourceControlShareLevel = (typeof SOURCE_CONTROL_SHARE_LEVELS)[number];
export type SourceControlActionKind = "read" | "act";
export const VERIFIED_CREDENTIAL_GRACE_MS = 10 * 60_000;

export type SourceControlDeniedCode =
  | "links-disabled"
  | "not-linked"
  | "link-expired"
  | "insufficient-scope"
  | "insufficient-link-access";

export type PeerSourceControlAccessDecision =
  | { allowed: true; permittedLevel: SourceControlShareLevel; effectiveOriginalLevel: SourceControlShareLevel }
  | { allowed: false; deniedCode: SourceControlDeniedCode; reason: string };

export interface SourceControlRouteInput {
  /** This (original) environment's choice about using another environment's credential. */
  originalLevel: SourceControlShareLevel;
  /** Optional server-derived ceiling from the stored peer link and grant; `originalLevel` can never exceed this. */
  permittedOriginalLevel?: SourceControlShareLevel;
  /** The answering environment's choice about sharing. */
  answeringLevel: SourceControlShareLevel;
  action: SourceControlActionKind;
  /** When the answering environment last verified its credential, null if never. */
  verifiedAt: number | null;
  answeringReachable: boolean;
  now: number;
}

export type SourceControlRouteDecision =
  | { allowed: true; usedGrace: boolean }
  | { allowed: false; reason: string };

const LEVEL_RANK: Record<SourceControlShareLevel, number> = { off: 0, read: 1, act: 2 };

/** Every source-control op is treated as mutating ("act") unless explicitly classified read-only. */
export function sourceControlActionKind(op: SourceControlRequest["op"]): SourceControlActionKind {
  return op === "pr-view" ? "read" : "act";
}

/** Least-privilege scope required to execute a routed source-control operation. */
export function requiredSourceControlScope(op: SourceControlRequest["op"]): EnvironmentScope {
  return sourceControlActionKind(op) === "read" ? "orchestration:read" : "source-control:write";
}

/**
 * Maximum source-control share level the answering server permits for a stored linked device.
 * Only an active `full` link holding `source-control:write` may perform mutating actions (`act`).
 */
export function serverPermittedSourceControlLevel(input: {
  linkAccess: LinkAccessMode;
  scopes: readonly string[];
}): SourceControlShareLevel {
  if (!input.scopes.includes("orchestration:read")) return "off";
  if (input.linkAccess === "full" && input.scopes.includes("source-control:write")) return "act";
  return "read";
}

/**
 * Server-side authority check for routed source control on the answering host.
 * Enforces Labs linksEnabled, an active stored peer link, required scopes and link access ceiling;
 * caller-supplied `requestedOriginalLevel` may only narrow below what the server permits, never escalate.
 */
export function decidePeerSourceControlAccess(input: {
  labsEnabled: boolean;
  link: { access: LinkAccessMode; state: LinkState } | null;
  scopes: readonly string[];
  action: SourceControlActionKind;
  requestedOriginalLevel: SourceControlShareLevel;
}): PeerSourceControlAccessDecision {
  if (!input.labsEnabled) {
    return { allowed: false, deniedCode: "links-disabled", reason: "Environment links are off in Labs on this machine." };
  }
  if (!input.link) {
    return { allowed: false, deniedCode: "not-linked", reason: "Source-control routing is only available to linked environments." };
  }
  if (input.link.state === "revoked") {
    return { allowed: false, deniedCode: "link-expired", reason: "The link was revoked." };
  }
  if (input.link.state === "expired") {
    return { allowed: false, deniedCode: "link-expired", reason: "The link expired after 30 days." };
  }
  const neededScope: EnvironmentScope = input.action === "read" ? "orchestration:read" : "source-control:write";
  if (!input.scopes.includes(neededScope)) {
    return {
      allowed: false,
      deniedCode: "insufficient-scope",
      reason: `This device was not given the ${neededScope} permission.`,
    };
  }
  const permittedLevel = serverPermittedSourceControlLevel({ linkAccess: input.link.access, scopes: input.scopes });
  if (input.action === "act" && LEVEL_RANK[permittedLevel] < LEVEL_RANK.act) {
    return {
      allowed: false,
      deniedCode: "insufficient-link-access",
      reason: "This link does not allow source-control actions.",
    };
  }
  const effectiveOriginalLevel: SourceControlShareLevel =
    LEVEL_RANK[input.requestedOriginalLevel] <= LEVEL_RANK[permittedLevel]
      ? input.requestedOriginalLevel
      : permittedLevel;
  return { allowed: true, permittedLevel, effectiveOriginalLevel };
}

/** Both ends must enable it, and the lower of the two levels (clamped by any server-side ceiling) applies. */
export function decideSourceControlRoute(input: SourceControlRouteInput): SourceControlRouteDecision {
  if (input.originalLevel === "off") return { allowed: false, reason: "This environment does not use other environments' credentials." };
  if (input.permittedOriginalLevel === "off") return { allowed: false, reason: "This link does not allow source-control access." };
  if (input.answeringLevel === "off") return { allowed: false, reason: "The other environment does not share its source-control access." };
  const originalRank =
    input.permittedOriginalLevel === undefined
      ? LEVEL_RANK[input.originalLevel]
      : Math.min(LEVEL_RANK[input.originalLevel], LEVEL_RANK[input.permittedOriginalLevel]);
  const level = Math.min(originalRank, LEVEL_RANK[input.answeringLevel]);
  if (input.action === "act" && level < LEVEL_RANK.act) {
    return { allowed: false, reason: "Both environments must choose Read and act to take an action." };
  }
  if (input.verifiedAt === null) return { allowed: false, reason: "The other environment's credential is not verified." };
  if (input.answeringReachable) return { allowed: true, usedGrace: false };
  if (input.now - input.verifiedAt <= VERIFIED_CREDENTIAL_GRACE_MS) return { allowed: true, usedGrace: true };
  return { allowed: false, reason: "The other environment is unreachable and its verified credential is older than ten minutes." };
}

/** An action whose outcome is unknown is surfaced to the person; it is never retried elsewhere. */
export function mayRetryElsewhere(outcome: "done" | "refused" | "failed" | "uncertain"): boolean {
  return outcome === "refused";
}

// ---------------------------------------------------------------------------------------------
// Peer endpoints served by the listener: resources, usage, routed source control
// ---------------------------------------------------------------------------------------------

export interface PeerResourceReport {
  name: string;
  /** Fractions 0..1; null when this machine could not measure. */
  cpuLoad: number | null;
  memoryUsed: number | null;
}

export interface PeerUsageAnswer {
  status: "ready" | "scanning" | "unavailable";
  tokens?: number;
  costUsd?: number;
  historyKey?: string;
  notice?: string;
}

export const sourceControlRequestSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("pr-view"),
    repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u),
    number: z.number().int().positive().max(10_000_000),
    /** The asking environment's own choice; the answering side also needs its own. */
    originalLevel: z.enum(SOURCE_CONTROL_SHARE_LEVELS),
  }),
  z.object({
    op: z.literal("pr-comment"),
    repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u),
    number: z.number().int().positive().max(10_000_000),
    body: z.string().min(1).max(10_000),
    originalLevel: z.enum(SOURCE_CONTROL_SHARE_LEVELS),
  }),
]);
export type SourceControlRequest = z.infer<typeof sourceControlRequestSchema>;

export type SourceControlOutcome = "done" | "refused" | "failed" | "uncertain";
export interface SourceControlAnswer {
  outcome: SourceControlOutcome;
  message?: string;
  output?: string;
  usedGrace?: boolean;
  /** Present when denied by server-side peer link or scope policy (mapped to HTTP 403 by the listener). */
  deniedCode?: SourceControlDeniedCode;
}
