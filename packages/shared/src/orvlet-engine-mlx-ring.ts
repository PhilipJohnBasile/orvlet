// Ring groups (specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md, "Ring groups in
// Settings"): the group file the user writes or creates, the commands Settings sends, and the state
// Main reports. Nothing here carries the pairing secret or the API token: the secret file is
// described only by `ownerOnly` and `valid`, and the token never leaves Main.
import { z } from "zod";

export const MLX_RING_SETTINGS_FILE_NAME = "mlx-ring.json";
export const MLX_RING_MIN_RANKS = 2;
export const MLX_RING_MAX_RANKS = 8;
export const MLX_RING_STOP_GRACE_MS = 3_000;
export const MLX_RING_MAX_TEST_PROMPT_CHARS = 2_000;
export const MLX_RING_GROUP_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u;

const absolutePathSchema = z
  .string()
  .min(2)
  .max(1_024)
  .refine((value) => value.startsWith("/") && !value.includes("\0"), "Must be an absolute path.");

export const mlxRingEndpointSchema = z.object({ host: z.string().min(7).max(15), port: z.number().int() }).strict();
export type MlxRingEndpoint = z.infer<typeof mlxRingEndpointSchema>;

/** The Engine's group file shape (`DistributedMLXRingConfiguration`). */
export const mlxRingGroupFileSchema = z
  .object({
    groupID: z.string(),
    ranks: z.array(mlxRingEndpointSchema).max(64),
    allowLoopback: z.boolean().optional(),
    /** Row 2399: "ring" (default) or "jaccl". */
    backend: z.enum(["ring", "jaccl"]).optional(),
    jaccl: z
      .object({
        devicesFile: absolutePathSchema,
        coordinator: z.string().min(3).max(255),
        preferRing: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type MlxRingGroupFile = z.infer<typeof mlxRingGroupFileSchema>;

function ipv4Octets(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^(0|[1-9][0-9]{0,2})$/u.test(part) ? Number(part) : Number.NaN));
  return octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255) ? octets : null;
}

function normalizeLinkAddress(host: string): string {
  const trimmed = host.trim();
  const unwrapped = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  const zoneIndex = unwrapped.indexOf("%");
  return (zoneIndex >= 0 ? unwrapped.slice(0, zoneIndex) : unwrapped).toLowerCase();
}

function isIpv6LinkLocalAddress(host: string): boolean {
  const normalized = normalizeLinkAddress(host);
  if (!normalized.includes(":") || !/^[0-9a-f:.]+$/u.test(normalized)) return false;
  const doubleColonParts = normalized.split("::");
  if (doubleColonParts.length > 2) return false;
  const firstGroup = normalized.split(":")[0];
  if (!firstGroup || firstGroup.length > 4 || !/^[0-9a-f]{1,4}$/u.test(firstGroup)) return false;
  const hextet = Number.parseInt(firstGroup, 16);
  // RFC 4291 fe80::/10 link-local unicast range (0xfe80..0xfebf).
  return (hextet & 0xffc0) === 0xfe80;
}

/** True for self-assigned link-local addresses: IPv4 169.254.0.0/16 or IPv6 fe80::/10 (row 2455). */
export function isLinkLocalAddress(host: string): boolean {
  const normalized = normalizeLinkAddress(host);
  const octets = ipv4Octets(normalized);
  if (octets) return octets[0] === 169 && octets[1] === 254;
  return isIpv6LinkLocalAddress(normalized);
}

/** Private (RFC 1918), link-local (169.254/16, Thunderbolt Bridge) or Tailscale (100.64/10) IPv4. */
export function isMlxRingPeerAddress(host: string): boolean {
  const octets = ipv4Octets(host);
  if (!octets) return false;
  const [a, b] = octets as [number, number, number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/** The Engine's group rules, so Settings refuses what the Engine would refuse. Null when valid. */
export function mlxRingGroupProblem(group: MlxRingGroupFile): string | null {
  if (!MLX_RING_GROUP_ID_PATTERN.test(group.groupID)) return "The group ID must be 1 to 128 letters, digits, '.', '-' or '_'.";
  if (group.ranks.length < MLX_RING_MIN_RANKS || group.ranks.length > MLX_RING_MAX_RANKS) return "A ring group has 2 to 8 ranks.";
  const backend = group.backend ?? "ring";
  if (backend === "jaccl") {
    if (!group.jaccl) return "A jaccl group needs \"jaccl\": {\"devicesFile\": ..., \"coordinator\": \"host:port\"}.";
    const match = /^(127\.0\.0\.1|[0-9]{1,3}(?:\.[0-9]{1,3}){3}):([0-9]{1,5})$/u.exec(group.jaccl.coordinator);
    if (!match) return "The JACCL coordinator must be <IPv4 address>:<port> with a port of 1024 or more.";
    const host = match[1]!;
    const port = Number(match[2]);
    if (port < 1024 || port > 65_535) return "The JACCL coordinator must be <IPv4 address>:<port> with a port of 1024 or more.";
    if (host === "127.0.0.1" ? group.allowLoopback !== true : !isMlxRingPeerAddress(host)) {
      return host === "127.0.0.1"
        ? "A 127.0.0.1 JACCL coordinator needs loopback allowed (a one-Mac group)."
        : "The JACCL coordinator needs a private, link-local or Tailscale IPv4 address.";
    }
  } else if (group.jaccl) {
    return "The JACCL options need \"backend\": \"jaccl\".";
  }
  for (const endpoint of group.ranks) {
    if (endpoint.host === "127.0.0.1") {
      if (group.allowLoopback !== true) return "127.0.0.1 ranks need loopback allowed (a one-Mac ring of separate processes).";
    } else if (!isMlxRingPeerAddress(endpoint.host)) {
      return "Every rank needs a private, link-local or Tailscale IPv4 address.";
    }
    if (endpoint.port < 1024 || endpoint.port > 65_535) return "Ring ports must be from 1024 to 65535.";
  }
  if (new Set(group.ranks.map((endpoint) => `${endpoint.host}:${endpoint.port}`)).size !== group.ranks.length) {
    return "Every rank needs its own endpoint.";
  }
  return null;
}

export type DistributedTopology = "pipeline" | "tensor-split";

/** Inputs for applying the single-Mac MTP enable rule to a distributed plan preview (row 2455). */
export interface DistributedMtpPlanInput {
  topology: DistributedTopology; hasMtpHead?: boolean; recommendedDepth?: number | null;
  requestedDepth?: number | null; autoEnable?: boolean; hasIncompatibleLoadOptions?: boolean;
  distributedStageSupportsMtp?: boolean;
}

/** Result of applying the single-Mac MTP enable rule to a distributed plan preview (row 2455). */
export interface DistributedMtpPlanDecision {
  topology: DistributedTopology; singleMacWouldEnable: boolean; singleMacDepth: number | null;
  distributedEnabled: boolean; effectiveDepth: number | null; status: "off" | "enabled" | "refused"; summary: string;
}

function validMtpDepth(depth: number | null | undefined): number | null {
  return typeof depth === "number" && Number.isInteger(depth) && depth >= 1 && depth <= 3 ? depth : null;
}

/**
 * Applies the single-Mac MTP enable rule cleanly across distributed pipeline and tensor-split plan
 * previews (row 2455). Fails closed when the single-Mac rule selects MTP on a distributed stage
 * without a verifier so no rank silently drops or independently enables an MTP head.
 */
export function evaluateDistributedMtpPlan(input: DistributedMtpPlanInput): DistributedMtpPlanDecision {
  const stageLabel = input.topology === "pipeline" ? "pipeline stages" : "tensor-split ranks";
  const off = (summary: string): DistributedMtpPlanDecision => ({
    topology: input.topology, singleMacWouldEnable: false, singleMacDepth: null,
    distributedEnabled: false, effectiveDepth: null, status: "off", summary,
  });
  if (input.hasMtpHead !== true) return off("MTP: off (single-Mac rule selects target-only decode for checkpoints without an MTP head).");
  if (input.hasIncompatibleLoadOptions === true) return off("MTP: off (single-Mac MTP rule skips activation when incompatible load options are set).");
  let singleMacDepth: number | null = null;
  if (input.requestedDepth !== undefined && input.requestedDepth !== null) {
    singleMacDepth = validMtpDepth(input.requestedDepth);
    if (singleMacDepth === null) return off("MTP: off (requested MTP depth is outside the supported 1–3 range).");
  } else if (input.autoEnable === false) {
    return off("MTP: off (single-Mac MTP auto-activation is disabled).");
  } else {
    singleMacDepth = validMtpDepth(input.recommendedDepth);
    if (singleMacDepth === null) return off("MTP: off (checkpoint has no recommended single-Mac MTP depth; set an explicit depth 1–3 to opt in).");
  }
  if (input.distributedStageSupportsMtp === true) {
    return {
      topology: input.topology, singleMacWouldEnable: true, singleMacDepth,
      distributedEnabled: true, effectiveDepth: singleMacDepth, status: "enabled",
      summary: `MTP: enabled at depth ${singleMacDepth} across ${stageLabel} (matching the single-Mac enable rule).`,
    };
  }
  return {
    topology: input.topology, singleMacWouldEnable: true, singleMacDepth,
    distributedEnabled: false, effectiveDepth: null, status: "refused",
    summary: `MTP: refused fail-closed for ${stageLabel} (single-Mac rule selects depth ${singleMacDepth}, but distributed ${stageLabel} do not yet verify MTP heads; no rank silently drops or enables MTP).`,
  };
}

/** The plan-preview sentence under the group preview (rows 2399 & 2455). */
export function describeMlxRingPlanPreview(
  group: Pick<MlxRingGroupFile, "backend"> & { size?: number; mtp?: Omit<DistributedMtpPlanInput, "topology"> },
): string {
  const mtp = evaluateDistributedMtpPlan({ topology: "pipeline", ...group.mtp });
  const transport =
    group.backend === "jaccl"
      ? "Plan: JACCL RDMA over a direct Thunderbolt 5 link (requires direct Thunderbolt and macOS RDMA enabled; enable RDMA in Recovery on every Mac and write the JACCL devices matrix; macOS 26.2 or later is required). Orvlet never enables RDMA or changes the network, and without the link no group forms."
      : "Plan: the authenticated TLS ring over the private addresses in the group file. Each rank proves the pairing secret; the ring is the default and the fallback.";
  return `${transport} ${mtp.summary}`;
}

/** "host:port" lines (blank lines ignored) as endpoints, in rank order. */
export function parseMlxRingEndpointLines(text: string): { endpoints: MlxRingEndpoint[] } | { problem: string } {
  const endpoints: MlxRingEndpoint[] = [];
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^([0-9.]{7,15}):([0-9]{1,5})$/u.exec(line);
    if (!match || !ipv4Octets(match[1]!)) return { problem: `"${line.slice(0, 40)}" is not <IPv4 address>:<port>.` };
    endpoints.push({ host: match[1]!, port: Number(match[2]) });
  }
  return { endpoints };
}

/** A network interface of this Mac, as the plan preview sees it (row 2455). */
export interface MlxRingLocalInterface {
  name: string;
  address: string;
  kind: "wifi" | "thunderbolt-bridge" | "other";
}

/**
 * Plan-preview warnings for a ring group (row 2455): a rank on a self-assigned link-local
 * (169.254.0.0/16 or fe80::) address means the Thunderbolt Bridge has no fixed address set by the
 * user and may change on reconnect; a rank on Wi-Fi runs the ring over a link far slower than
 * Thunderbolt. Never blocks a start.
 */
export function mlxRingLinkWarnings(
  ranks: ReadonlyArray<{ rank: number; host: string; linkKind?: MlxRingLocalInterface["kind"] }>,
  interfaces: readonly MlxRingLocalInterface[] = [],
): string[] {
  const warnings: string[] = [];
  const selfAssigned = ranks.filter((entry) => isLinkLocalAddress(entry.host));
  if (selfAssigned.length > 0) {
    warnings.push(
      `Rank ${selfAssigned.map((entry) => entry.rank).join(", ")} use a self-assigned link-local (169.254.0.0/16 or fe80::) address. The Thunderbolt Bridge has no fixed address you set, and it can change when the cable is reconnected; give each Mac a fixed address on the bridge.`,
    );
  }
  for (const entry of ranks) {
    const normalizedHost = normalizeLinkAddress(entry.host);
    const link = interfaces.find((candidate) => normalizeLinkAddress(candidate.address) === normalizedHost);
    if (link?.kind === "wifi") {
      warnings.push(`Rank ${entry.rank} (${entry.host}) is on this Mac's Wi-Fi (${link.name}). A Wi-Fi link is far slower than Thunderbolt and will limit decode speed.`);
    } else if (entry.linkKind === "wifi") {
      warnings.push(`Rank ${entry.rank} (${entry.host}) uses a Wi-Fi link. A Wi-Fi link is far slower than Thunderbolt and will limit decode speed.`);
    }
  }
  return warnings;
}

export const mlxRingLocalRanksSchema = z.union([z.literal("all"), z.number().int().min(0).max(MLX_RING_MAX_RANKS - 1)]);
export type MlxRingLocalRanks = z.infer<typeof mlxRingLocalRanksSchema>;

/** What Settings keeps between launches: paths and the rank, never the secret or a token. */
export const mlxRingSettingsSchema = z
  .object({
    groupFilePath: absolutePathSchema.optional(),
    pskFilePath: absolutePathSchema.optional(),
    modelDirectory: absolutePathSchema.optional(),
    localRanks: mlxRingLocalRanksSchema.default(0),
  })
  .strict();
export type MlxRingSettings = z.infer<typeof mlxRingSettingsSchema>;

export const mlxRingCommandSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("configure"),
      groupFilePath: absolutePathSchema.nullable().optional(),
      pskFilePath: absolutePathSchema.nullable().optional(),
      modelDirectory: absolutePathSchema.nullable().optional(),
      localRanks: mlxRingLocalRanksSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("createGroup"),
      groupID: z.string().max(128),
      endpoints: z.string().max(2_000),
      allowLoopback: z.boolean(),
    })
    .strict(),
  z.object({ type: z.literal("start") }).strict(),
  z.object({ type: z.literal("stop") }).strict(),
  z
    .object({
      type: z.literal("testRequest"),
      prompt: z.string().trim().min(1).max(MLX_RING_MAX_TEST_PROMPT_CHARS),
      maxTokens: z.number().int().min(1).max(512).default(64),
    })
    .strict(),
]);
export type MlxRingCommand = z.input<typeof mlxRingCommandSchema>;

export const MLX_RING_RANK_STATES = ["starting", "joined", "loaded", "ready", "serving", "failed", "stopped"] as const;
export type MlxRingRankState = (typeof MLX_RING_RANK_STATES)[number];

export const mlxRingRankStatusSchema = z
  .object({
    rank: z.number().int().min(0).max(MLX_RING_MAX_RANKS - 1),
    state: z.enum(MLX_RING_RANK_STATES),
    pid: z.number().int().positive().optional(),
    /** Engine failure code: peer_lost, cancelled, timeout, peer_authentication_failed, config_mismatch, … */
    code: z.string().max(64).optional(),
    message: z.string().max(500).optional(),
    layers: z.string().max(32).optional(),
    turns: z.number().int().nonnegative().optional(),
    exitCode: z.number().int().nullable().optional(),
    signal: z.string().max(16).nullable().optional(),
  })
  .strict();
export type MlxRingRankStatus = z.infer<typeof mlxRingRankStatusSchema>;

export const mlxRingTestResultSchema = z
  .object({
    ok: z.boolean(),
    at: z.number().int().nonnegative(),
    text: z.string().max(20_000).optional(),
    finishReason: z.string().max(32).optional(),
    completionTokens: z.number().int().nonnegative().optional(),
    /** The answer's `usage.distributed`: backend, size, each rank's layer range and steps served. */
    distributed: z
      .object({
        backend: z.string().max(32),
        size: z.number().int(),
        turn: z.number().int(),
        sampling: z.string().max(32),
        decodeTokensPerSecond: z.number(),
        ranks: z
          .array(z.object({ rank: z.number().int(), firstLayer: z.number().int(), endLayerExclusive: z.number().int(), stepsServed: z.number().int() }).strict())
          .max(MLX_RING_MAX_RANKS),
      })
      .strict()
      .optional(),
    error: z.string().max(500).optional(),
    code: z.string().max(64).optional(),
  })
  .strict();
export type MlxRingTestResult = z.infer<typeof mlxRingTestResultSchema>;

export const mlxRingStateSchema = z
  .object({
    /** False when this build has no Orvlet Engine (non-macOS or not bundled). */
    available: z.boolean(),
    settings: mlxRingSettingsSchema,
    group: z
      .object({
        groupID: z.string().max(128),
        size: z.number().int(),
        allowLoopback: z.boolean(),
        allLoopback: z.boolean(),
        /** Row 2399: the group file's backend; absent from an older Main means ring. */
        backend: z.enum(["ring", "jaccl"]).optional(),
        jacclDevicesFile: z.string().max(1_024).optional(),
        jacclCoordinator: z.string().max(255).optional(),
        ranks: z.array(z.object({ rank: z.number().int(), host: z.string().max(64), port: z.number().int() }).strict()).max(MLX_RING_MAX_RANKS),
      })
      .strict()
      .optional(),
    groupProblem: z.string().max(500).optional(),
    /** Plan-preview link warnings for the group (row 2455); never block a start. */
    linkWarnings: z.array(z.string().max(400)).max(16).optional(),
    /** The secret file's checks only; never its content. */
    secret: z.object({ ownerOnly: z.boolean(), valid: z.boolean(), problem: z.string().max(300).optional() }).strict().optional(),
    model: z.object({ name: z.string().max(255), problem: z.string().max(300).optional() }).strict().optional(),
    run: z
      .object({
        startedAt: z.number().int().nonnegative(),
        localRanks: z.array(z.number().int()).max(MLX_RING_MAX_RANKS),
        ranks: z.array(mlxRingRankStatusSchema).max(MLX_RING_MAX_RANKS),
        /** Rank 0 on this Mac, once ready: its loopback endpoint and model. */
        endpoint: z.object({ baseUrl: z.string().max(64), model: z.string().max(400) }).strict().optional(),
        active: z.boolean(),
      })
      .strict()
      .optional(),
    lastTest: mlxRingTestResultSchema.optional(),
    canStart: z.boolean(),
    startProblem: z.string().max(500).optional(),
  })
  .strict();
export type MlxRingState = z.infer<typeof mlxRingStateSchema>;

export const mlxRingCommandResultSchema = z
  .object({ ok: z.boolean(), message: z.string().max(500).optional(), state: mlxRingStateSchema })
  .strict();
export type MlxRingCommandResult = z.infer<typeof mlxRingCommandResultSchema>;

/** A progress line of `orvlet-engine mlx-ring-serve` (stdout JSON). Unknown lines are ignored. */
export const mlxRingEventLineSchema = z
  .object({
    event: z.enum(["joined", "loaded", "warmup", "ready", "turn", "step"]),
    rank: z.number().int(),
    port: z.number().int().min(1).max(65_535).optional(),
    model: z.string().max(400).optional(),
    firstLayer: z.number().int().optional(),
    endLayerExclusive: z.number().int().optional(),
    turn: z.number().int().optional(),
  })
  .passthrough();
export type MlxRingEventLine = z.infer<typeof mlxRingEventLineSchema>;

/** The one failure line a rank writes before it exits. */
export const mlxRingFailureLineSchema = z
  .object({ ok: z.literal(false), code: z.string().max(64), message: z.string().max(2_000) })
  .passthrough();
