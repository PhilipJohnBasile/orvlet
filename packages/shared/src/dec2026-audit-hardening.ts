// SPDX-License-Identifier: Apache-2.0
// Pure-CPU security and reasoning/context hygiene guards from the Dec 9, 2026 Audit Council
// (specs/dec-2026-audit-council-upgrades.md).
import { z } from "zod";

export const turnOriginSchema = z.enum([
  "human-interactive",
  "routine-cron",
  "remote-bridge",
  "subagent",
  // A turn the runtime started itself (wake-up, subagent message, goal continuation, workflow
  // actor) whose originating turn is not known: it fails closed to unattended.
  "automatic",
]);
export type TurnOrigin = z.infer<typeof turnOriginSchema>;

/** The origin of a turn and its automation, carried into the turns the runtime starts from it. */
export interface TurnOriginStamp {
  readonly origin: TurnOrigin;
  readonly automationId?: string;
}

/** A stored stamp, or undefined when the value is not one. */
export function parseTurnOriginStamp(value: unknown): TurnOriginStamp | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const origin = turnOriginSchema.safeParse(record.origin);
  if (!origin.success) return undefined;
  const automationId = typeof record.automationId === "string" && record.automationId.trim() ? record.automationId : undefined;
  return { origin: origin.data, ...(automationId ? { automationId } : {}) };
}

/**
 * The stamp of one turn that answers several runtime-started inputs at once: the first unattended
 * stamp wins, a missing stamp makes it `automatic`, and only all-interactive stays interactive.
 */
export function strictestTurnOriginStamp(stamps: ReadonlyArray<TurnOriginStamp | undefined>): TurnOriginStamp {
  const unattended = stamps.find((stamp) => stamp !== undefined && stamp.origin !== "human-interactive");
  if (unattended) return unattended;
  if (stamps.length === 0 || stamps.some((stamp) => stamp === undefined)) return { origin: "automatic" };
  return { origin: "human-interactive" };
}

export interface UnattendedTurnAction {
  readonly kind: "git-push" | "git-merge" | "git-tag-release" | "allow-all-yolo" | "shell" | "read";
  readonly targetBranch?: string;
  readonly sandboxed?: boolean;
  readonly commandText?: string;
}

export interface UnattendedTurnDecision {
  readonly allowed: boolean;
  readonly reason: string;
  readonly origin: TurnOrigin;
  readonly attenuatedCapability?: "worktree-only" | "draft-pr-only" | "sandbox-required";
}

const PROTECTED_BRANCH_PATTERN = /^(?:refs\/heads\/)?(?:main|master|production|prod|release\/.+)$/iu;
const SHELL_SHIP_PATTERN =
  /\bgit\s+(?:(?:-c\s+\S+|--git-dir=\S+|--work-tree=\S+|-C\s+\S+)\s+)*(?:push|merge|tag)\b|\bgh\s+(?:pr\s+merge|release\s+create)\b/iu;

/**
 * Enforces structural capability attenuation on unattended turns (`routine-cron`, `remote-bridge`,
 * `subagent`): prevents merges, releases, protected-branch pushes, and unsandboxed allow-all/YOLO.
 */
export function evaluateUnattendedTurnCapability(
  origin: TurnOrigin,
  action: UnattendedTurnAction,
): UnattendedTurnDecision {
  if (origin === "human-interactive") {
    if (action.kind === "allow-all-yolo" && action.sandboxed === false) {
      return {
        allowed: false,
        origin,
        attenuatedCapability: "sandbox-required",
        reason: "Allow-all / YOLO execution requires an active OS sandbox.",
      };
    }
    return { allowed: true, origin, reason: "Interactive human turn permitted." };
  }

  if (action.kind === "allow-all-yolo") {
    return {
      allowed: false,
      origin,
      attenuatedCapability: "sandbox-required",
      reason: `Unattended turn (${origin}) cannot enable allow-all / YOLO mode.`,
    };
  }
  if (action.kind === "git-merge" || action.kind === "git-tag-release") {
    return {
      allowed: false,
      origin,
      attenuatedCapability: "draft-pr-only",
      reason: `Unattended turn (${origin}) cannot run ${action.kind}; create a draft PR instead.`,
    };
  }
  if (action.kind === "git-push") {
    const branch = action.targetBranch?.trim() ?? "";
    if (!branch || PROTECTED_BRANCH_PATTERN.test(branch)) {
      return {
        allowed: false,
        origin,
        attenuatedCapability: "draft-pr-only",
        reason: `Unattended turn (${origin}) cannot push to protected or unspecified branch (${branch || "default"}).`,
      };
    }
    return {
      allowed: true,
      origin,
      attenuatedCapability: "worktree-only",
      reason: `Unattended turn (${origin}) allowed to push non-protected feature branch ${branch}.`,
    };
  }
  if (action.kind === "shell" && action.commandText && SHELL_SHIP_PATTERN.test(action.commandText)) {
    return {
      allowed: false,
      origin,
      attenuatedCapability: "draft-pr-only",
      reason: `Unattended turn (${origin}) blocked shell command attempting git push/merge/tag or release.`,
    };
  }
  return {
    allowed: true,
    origin,
    attenuatedCapability: "worktree-only",
    reason: `Unattended turn (${origin}) admitted under worktree-only attenuation.`,
  };
}

/** Permission modes that skip approval prompts (Full access). */
const FULL_ACCESS_PERMISSION_MODES: ReadonlySet<string> = new Set(["yolo", "turbo"]);

export function isFullAccessPermissionMode(mode: string | undefined): boolean {
  return mode !== undefined && FULL_ACCESS_PERMISSION_MODES.has(mode);
}

/**
 * YOLO latch (specs/dec-2026-audit-council-upgrades.md): an unattended turn cannot raise the task to
 * Full access. Keeping or lowering the mode is allowed; interactive turns are not limited here.
 */
export function evaluateUnattendedModeRaise(
  origin: TurnOrigin,
  change: { readonly from: string | undefined; readonly to: string | undefined },
): UnattendedTurnDecision {
  if (origin === "human-interactive" || !isFullAccessPermissionMode(change.to) || isFullAccessPermissionMode(change.from)) {
    return { allowed: true, origin, reason: "No Full access raise in an unattended turn." };
  }
  const verdict = evaluateUnattendedTurnCapability(origin, { kind: "allow-all-yolo", sandboxed: false });
  return verdict.allowed ? verdict : { ...verdict, reason: `Unattended turn (${origin}) cannot switch on Full access (${change.to}).` };
}

/** The mode an unattended turn in Full access is evaluated in: Ask before changes. */
export const UNATTENDED_FULL_ACCESS_FALLBACK_MODE = "build" as const;

/**
 * No Full access in an unattended turn (specs/dec-2026-audit-council-upgrades.md): a routine-cron,
 * remote-bridge or subagent turn whose mode is `yolo` or `turbo` is evaluated in Ask before changes.
 * The stored mode is not changed; only the evaluation of that turn.
 */
export function resolveUnattendedPermissionMode<M extends string>(
  origin: TurnOrigin | undefined,
  mode: M,
): { readonly mode: M | typeof UNATTENDED_FULL_ACCESS_FALLBACK_MODE; readonly attenuated: boolean } {
  if (!origin || origin === "human-interactive" || !isFullAccessPermissionMode(mode)) return { mode, attenuated: false };
  return { mode: UNATTENDED_FULL_ACCESS_FALLBACK_MODE, attenuated: true };
}

const UNATTENDED_ORIGIN_LABEL: Record<Exclude<TurnOrigin, "human-interactive">, string> = {
  "routine-cron": "scheduled run",
  "remote-bridge": "remote message",
  subagent: "subagent",
  automatic: "automatic turn",
};

/** The plain notice shown in the run's record when an unattended turn was kept out of Full access. */
export function unattendedFullAccessNotice(origin: TurnOrigin): string {
  const label = origin === "human-interactive" ? "turn" : UNATTENDED_ORIGIN_LABEL[origin];
  return `Full access does not run unattended. This ${label} used Ask before changes; the saved mode is unchanged.`;
}

export interface ConversationMessageBlock {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly provider?: string;
  readonly text?: string;
  readonly thinking?: string;
  readonly thinkingSignature?: string;
  readonly mediaHandles?: ReadonlyArray<{ id: string; mimeType: string; approxTokens: number }>;
}

export interface RelocatedReasoningResult {
  readonly messages: ConversationMessageBlock[];
  readonly relocatedCount: number;
  readonly strippedSignatures: number;
}

/**
 * Scrubs or relocates foreign-provider reasoning blocks when switching providers mid-thread
 * (preventing Anthropic `reasoning_extraction` refusals when switching from OpenAI/Google/local).
 */
export function relocateDemotedReasoning(
  messages: readonly ConversationMessageBlock[],
  targetProvider: string,
): RelocatedReasoningResult {
  const normalizedTarget = targetProvider.trim().toLowerCase();
  let relocatedCount = 0;
  let strippedSignatures = 0;

  const next = messages.map((msg) => {
    if (msg.role !== "assistant" || !msg.thinking) return { ...msg };
    const sourceProvider = msg.provider?.trim().toLowerCase() ?? "";
    const sameProvider = sourceProvider.length > 0 && sourceProvider === normalizedTarget;
    if (sameProvider && (normalizedTarget !== "anthropic" || Boolean(msg.thinkingSignature))) {
      return { ...msg };
    }
    relocatedCount += 1;
    if (msg.thinkingSignature) strippedSignatures += 1;
    const summaryPrefix = `[Prior reasoning from ${sourceProvider || "previous-model"} omitted for provider compatibility]`;
    const mergedText = msg.text ? `${summaryPrefix}\n${msg.text}` : summaryPrefix;
    return {
      role: msg.role,
      provider: msg.provider,
      text: mergedText,
      ...(msg.mediaHandles ? { mediaHandles: msg.mediaHandles } : {}),
    };
  });

  return { messages: next, relocatedCount, strippedSignatures };
}

export interface ContextSheddingResult {
  readonly messages: ConversationMessageBlock[];
  readonly thinkingBlocksDropped: number;
  readonly mediaBlobsSpilled: number;
  readonly estimatedTokensSaved: number;
  readonly stillExceedsBudget: boolean;
}

function estimateCharsTokens(text: string | undefined): number {
  return text ? Math.ceil(text.length / 4) : 0;
}

function estimateTotalTokens(messages: readonly ConversationMessageBlock[]): number {
  let total = 0;
  for (const m of messages) {
    total += estimateCharsTokens(m.text) + estimateCharsTokens(m.thinking);
    for (const media of m.mediaHandles ?? []) total += media.approxTokens;
  }
  return total;
}

/**
 * Progressive context-shedding ladder before lossy compaction:
 * 1) Drop oldest assistant thinking blocks (preserving the last `keepRecentTurns` turns).
 * 2) Spill oldest inline media handles into compact artifact stubs.
 */
export function shedContextBeforeCompaction(
  messages: readonly ConversationMessageBlock[],
  options: { readonly maxTokens: number; readonly keepRecentTurns?: number },
): ContextSheddingResult {
  const keepRecent = Math.max(1, options.keepRecentTurns ?? 2);
  const cutoff = Math.max(0, messages.length - keepRecent);
  const out = messages.map((m) => ({
    ...m,
    ...(m.mediaHandles ? { mediaHandles: [...m.mediaHandles] } : {}),
  }));
  let currentTokens = estimateTotalTokens(out);
  let thinkingBlocksDropped = 0;
  let mediaBlobsSpilled = 0;
  let estimatedTokensSaved = 0;

  // Stage 1: drop older thinking blocks before touching user/assistant text
  for (let i = 0; i < cutoff && currentTokens > options.maxTokens; i += 1) {
    const msg = out[i]!;
    if (msg.role === "assistant" && msg.thinking) {
      const saved = estimateCharsTokens(msg.thinking);
      delete msg.thinking;
      delete msg.thinkingSignature;
      thinkingBlocksDropped += 1;
      estimatedTokensSaved += saved;
      currentTokens -= saved;
    }
  }

  // Stage 2: spill oldest inline media blobs into lightweight artifact handles
  for (let i = 0; i < cutoff && currentTokens > options.maxTokens; i += 1) {
    const msg = out[i]!;
    if (msg.mediaHandles && msg.mediaHandles.length > 0) {
      const spilled = msg.mediaHandles;
      const saved = spilled.reduce((sum, item) => sum + Math.max(0, item.approxTokens - 16), 0);
      const stub = spilled.map((item) => `[spilled-media:${item.id} (${item.mimeType})]`).join(" ");
      msg.text = msg.text ? `${msg.text}\n${stub}` : stub;
      delete msg.mediaHandles;
      mediaBlobsSpilled += spilled.length;
      estimatedTokensSaved += saved;
      currentTokens -= saved;
    }
  }

  return {
    messages: out,
    thinkingBlocksDropped,
    mediaBlobsSpilled,
    estimatedTokensSaved,
    stillExceedsBudget: currentTokens > options.maxTokens,
  };
}

export interface StrictThinkingGuardState {
  readonly insideThinkBlock: boolean;
  readonly thinkingTokensGenerated: number;
  readonly maxThinkingTokens?: number;
  readonly candidateIsEos: boolean;
  readonly strictThinking: boolean;
}

export interface StrictThinkingGuardVerdict {
  readonly suppressEos: boolean;
  readonly forceCloseThinkTag: boolean;
  readonly reason: string;
}

/**
 * Splash 1.7.8/1.8.0 `--strict-thinking` EOS guard + hard thinking-budget enforcement:
 * prevents reasoning models from emitting `<eos>` inside an unclosed `<think>` block and
 * forces `</think>` once the configured thinking token cap is reached.
 */
export function evaluateStrictThinkingEosGuard(
  state: StrictThinkingGuardState,
): StrictThinkingGuardVerdict {
  if (!state.insideThinkBlock) {
    return { suppressEos: false, forceCloseThinkTag: false, reason: "Outside think block." };
  }
  if (
    state.maxThinkingTokens !== undefined &&
    state.maxThinkingTokens > 0 &&
    state.thinkingTokensGenerated >= state.maxThinkingTokens
  ) {
    return {
      suppressEos: state.candidateIsEos,
      forceCloseThinkTag: true,
      reason: `Thinking budget reached (${state.thinkingTokensGenerated}/${state.maxThinkingTokens}); inject </think> and emit answer.`,
    };
  }
  if (state.strictThinking && state.candidateIsEos) {
    return {
      suppressEos: true,
      forceCloseThinkTag: true,
      reason: "Blocked premature <eos> inside unclosed <think> block (--strict-thinking).",
    };
  }
  return { suppressEos: false, forceCloseThinkTag: false, reason: "Continue thinking." };
}

export interface McpToolDescriptorLite {
  readonly server: string;
  readonly name: string;
  readonly description?: string;
}

/**
 * Canonicalizes MCP tool lists into a fixed deterministic order so prefix/KV caches are never
 * invalidated by map-iteration or async server-startup race jitter (Unsloth v0.1.931 pattern).
 */
export function canonicalizeMcpToolListForCache<T extends McpToolDescriptorLite>(
  tools: readonly T[],
): T[] {
  return [...tools].sort((a, b) => {
    const serverCmp = a.server.localeCompare(b.server);
    if (serverCmp !== 0) return serverCmp;
    return a.name.localeCompare(b.name);
  });
}
