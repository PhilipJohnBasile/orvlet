// SPDX-License-Identifier: Apache-2.0
// Pre-compaction progressive context-shedding adapter (specs/dec-2026-audit-council-upgrades.md,
// row 3454): projects live runtime messages into `ConversationMessageBlock[]` and delegates the
// Stage-1 thinking / Stage-2 historical-media shedding ladder to `shedContextBeforeCompaction`
// from `@orvlet/shared/dec2026-audit-hardening` before heavy lossy compaction triggers.
import type { ModelMessageContent, ModelMessageContentBlock } from "@orvlet/contracts";
import {
  shedContextBeforeCompaction,
  type ConversationMessageBlock,
} from "@orvlet/shared/dec2026-audit-hardening";
import type { CompactModelMessage } from "./manual.js";
import { estimateMessageTokens } from "./manual.js";
import { DEFAULT_KEEP_RECENT_REASONING_TURNS } from "./reasoning-shedding.js";

const MEDIA_BASE64_TOKEN_RATIO = 0.125;
const MEDIA_MIN_APPROX_TOKENS = 256;
const MEDIA_MAX_APPROX_TOKENS = 4_096;
const SPILLED_MEDIA_STUB_TOKENS = 16;

export interface ProgressiveSheddingMessage extends CompactModelMessage {
  toolCallId?: string;
}

export interface ProgressiveSheddingResult<T extends ProgressiveSheddingMessage> {
  readonly messages: T[];
  readonly shedMessageIndices: readonly number[];
  readonly mediaTokensSavedByMessageIndex: ReadonlyMap<number, number>;
  readonly thinkingBlocksDropped: number;
  readonly mediaBlobsSpilled: number;
  readonly messagesTouched: number;
  readonly preTokenCount: number;
  readonly postTokenCount: number;
  readonly tokensSaved: number;
  readonly stillExceedsBudget: boolean;
}

interface ProjectedMediaRef {
  readonly blockIndex: number;
  readonly id: string;
  readonly mimeType: string;
  readonly approxTokens: number;
}

interface ProjectedMessageMeta {
  readonly canShedThinking: boolean;
  readonly thinkingTokens: number;
  readonly mediaRefs: readonly ProjectedMediaRef[];
}

function hasOpaqueReasoningBinding(providerOptions: unknown): boolean {
  const orvlet = (providerOptions as { orvlet?: { openaiReasoningBinding?: unknown } } | undefined)
    ?.orvlet;
  return Boolean(orvlet?.openaiReasoningBinding && typeof orvlet.openaiReasoningBinding === "object");
}

function isSheddableReasoningBlock(block: ModelMessageContentBlock): boolean {
  return block.type === "reasoning" && !hasOpaqueReasoningBinding(block.providerOptions);
}

function inlineMediaDescriptor(
  block: ModelMessageContentBlock,
  messageIndex: number,
  blockIndex: number,
): ProjectedMediaRef | undefined {
  if (block.type === "image" || block.type === "video") {
    const id = block.source?.id?.trim() || `${block.type}-${messageIndex}-${blockIndex}`;
    const bytes = Buffer.byteLength(block.dataUrl, "utf8");
    const approxTokens = Math.min(
      MEDIA_MAX_APPROX_TOKENS,
      Math.max(MEDIA_MIN_APPROX_TOKENS, Math.ceil(bytes * MEDIA_BASE64_TOKEN_RATIO)),
    );
    return { blockIndex, id, mimeType: block.mediaType, approxTokens };
  }
  if (block.type === "file" && block.dataUrl && !block.text) {
    const id =
      block.source?.id?.trim() || block.name?.trim() || `file-${messageIndex}-${blockIndex}`;
    const bytes = Buffer.byteLength(block.dataUrl, "utf8");
    const approxTokens = Math.min(
      MEDIA_MAX_APPROX_TOKENS,
      Math.max(MEDIA_MIN_APPROX_TOKENS, Math.ceil(bytes * MEDIA_BASE64_TOKEN_RATIO)),
    );
    return { blockIndex, id, mimeType: block.mediaType, approxTokens };
  }
  return undefined;
}

function opaqueReasoningProtectionCutoff(messages: readonly ProgressiveSheddingMessage[]): number {
  let lastUser = -1;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg?.role === "user" && !msg.toolCallId) lastUser = i;
  }
  const hasOpaqueInActiveTurn = messages.slice(lastUser + 1).some(
    (message) =>
      message.role === "assistant" &&
      Array.isArray(message.content) &&
      message.content.some(
        (block) => block.type === "reasoning" && hasOpaqueReasoningBinding(block.providerOptions),
      ),
  );
  return hasOpaqueInActiveTurn ? Math.max(0, lastUser) : messages.length;
}

function resolveProtectedCutoff(
  messages: readonly ProgressiveSheddingMessage[],
  keepRecentTurns: number,
  latestRealUserMessageIndex: number | undefined,
): number {
  const assistantIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === "assistant") assistantIndices.push(i);
  }
  let cutoff = messages.length;
  if (assistantIndices.length <= keepRecentTurns) {
    // Preserve every assistant turn when total assistant turns fit within keepRecentTurns.
    cutoff = assistantIndices.length > 0 ? assistantIndices[0]! : 0;
  } else {
    cutoff = Math.min(cutoff, assistantIndices[assistantIndices.length - keepRecentTurns]!);
  }
  cutoff = Math.min(cutoff, opaqueReasoningProtectionCutoff(messages));
  if (
    latestRealUserMessageIndex !== undefined &&
    Number.isInteger(latestRealUserMessageIndex) &&
    latestRealUserMessageIndex >= 0
  ) {
    cutoff = Math.min(cutoff, latestRealUserMessageIndex);
  }
  return Math.max(0, cutoff);
}

function toConversationRole(role: string): ConversationMessageBlock["role"] {
  if (role === "system" || role === "user" || role === "assistant" || role === "tool") {
    return role;
  }
  return "user";
}

function cloneContentBlock(block: ModelMessageContentBlock): ModelMessageContentBlock {
  switch (block.type) {
    case "image":
    case "video":
    case "file":
      return { ...block, source: block.source ? { ...block.source } : undefined };
    case "text":
    case "reasoning":
    case "resource_link":
      return {
        ...block,
        ...("providerOptions" in block && block.providerOptions
          ? { providerOptions: { ...block.providerOptions } }
          : {}),
      };
  }
}

/**
 * Runs deterministic two-stage progressive context shedding (`shedContextBeforeCompaction`) over a
 * non-mutated copy of `messages`:
 * - Stage 1: drop stale non-opaque assistant `reasoning` blocks before the protected tail.
 * - Stage 2: spill older historical user inline media blocks into `[spilled-media:...]` stubs.
 * Tool-result media, opaque provider-bound reasoning, recent assistant turns, and the latest real
 * user message are never modified.
 */
export function planAndApplyProgressiveShedding<T extends ProgressiveSheddingMessage>(input: {
  readonly messages: readonly T[];
  /** Inclusive token ceiling to reach (typically `autoCompactThreshold - 1`). */
  readonly maxTokens: number;
  /** Optional provider-reported token count including fixed system/tool overhead. */
  readonly currentTokenCount?: number;
  readonly latestRealUserMessageIndex?: number;
  readonly keepRecentTurns?: number;
}): ProgressiveSheddingResult<T> {
  const keepRecent = Math.max(1, input.keepRecentTurns ?? DEFAULT_KEEP_RECENT_REASONING_TURNS);
  const messageTokenCount = estimateMessageTokens(input.messages);
  const preTokenCount =
    input.currentTokenCount !== undefined &&
    Number.isFinite(input.currentTokenCount) &&
    input.currentTokenCount > 0
      ? Math.max(messageTokenCount, Math.floor(input.currentTokenCount))
      : messageTokenCount;

  if (!Number.isFinite(input.maxTokens) || input.maxTokens < 0 || preTokenCount <= input.maxTokens) {
    return {
      messages: [...input.messages],
      shedMessageIndices: [],
      mediaTokensSavedByMessageIndex: new Map(),
      thinkingBlocksDropped: 0,
      mediaBlobsSpilled: 0,
      messagesTouched: 0,
      preTokenCount,
      postTokenCount: preTokenCount,
      tokensSaved: 0,
      stillExceedsBudget: preTokenCount > input.maxTokens,
    };
  }

  const safeCutoff = resolveProtectedCutoff(
    input.messages,
    keepRecent,
    input.latestRealUserMessageIndex,
  );
  if (safeCutoff <= 0) {
    return {
      messages: [...input.messages],
      shedMessageIndices: [],
      mediaTokensSavedByMessageIndex: new Map(),
      thinkingBlocksDropped: 0,
      mediaBlobsSpilled: 0,
      messagesTouched: 0,
      preTokenCount,
      postTokenCount: preTokenCount,
      tokensSaved: 0,
      stillExceedsBudget: true,
    };
  }

  // Media blocks are estimated only as short placeholders by `estimateMessageTokens`; any extra
  // vision/media tokens live inside the unexplained gap between provider usage (`preTokenCount`)
  // and `messageTokenCount`. Never credit more media tokens than that gap, so shedding can never
  // under-count surviving text tokens.
  const unexplainedProviderOverhead = Math.max(0, preTokenCount - messageTokenCount);
  let remainingCreditableMediaTokens = unexplainedProviderOverhead;

  const blocks: ConversationMessageBlock[] = [];
  const metas: ProjectedMessageMeta[] = [];
  let projectedBlockTokens = 0;

  for (let i = 0; i < input.messages.length; i += 1) {
    const message = input.messages[i]!;
    const msgTokens = estimateMessageTokens([message]);
    let canShedThinking = false;
    let thinkingTokens = 0;
    const mediaRefs: ProjectedMediaRef[] = [];

    if (i < safeCutoff && Array.isArray(message.content)) {
      if (message.role === "assistant") {
        const remaining = message.content.filter((b) => !isSheddableReasoningBlock(b));
        if (remaining.length > 0 && remaining.length < message.content.length) {
          const withoutThinkingTokens = estimateMessageTokens([
            { ...message, content: remaining as ModelMessageContent },
          ]);
          thinkingTokens = Math.max(0, msgTokens - withoutThinkingTokens);
          canShedThinking = thinkingTokens > 0;
        }
      } else if (message.role === "user" && !message.toolCallId && remainingCreditableMediaTokens > SPILLED_MEDIA_STUB_TOKENS) {
        // Only historical user-attached inline media is spillable; tool-result media stays protected.
        for (let bIdx = 0; bIdx < message.content.length; bIdx += 1) {
          if (remainingCreditableMediaTokens <= SPILLED_MEDIA_STUB_TOKENS) break;
          const rawRef = inlineMediaDescriptor(message.content[bIdx]!, i, bIdx);
          if (!rawRef) continue;
          const creditableTokens = Math.min(rawRef.approxTokens, remainingCreditableMediaTokens);
          if (creditableTokens <= SPILLED_MEDIA_STUB_TOKENS) continue;
          remainingCreditableMediaTokens -= creditableTokens;
          mediaRefs.push({ ...rawRef, approxTokens: creditableTokens });
        }
      }
    }

    const baseTokens = Math.max(0, msgTokens - thinkingTokens);
    const mediaTokens = mediaRefs.reduce((sum, ref) => sum + ref.approxTokens, 0);
    projectedBlockTokens += baseTokens + thinkingTokens + mediaTokens;

    blocks.push({
      role: toConversationRole(message.role),
      ...(baseTokens > 0 ? { text: "x".repeat(baseTokens * 4) } : {}),
      ...(canShedThinking ? { thinking: "t".repeat(thinkingTokens * 4) } : {}),
      ...(mediaRefs.length > 0
        ? {
            mediaHandles: mediaRefs.map((ref) => ({
              id: ref.id,
              mimeType: ref.mimeType,
              approxTokens: ref.approxTokens,
            })),
          }
        : {}),
    });
    metas.push({ canShedThinking, thinkingTokens, mediaRefs });
  }

  // Account for any fixed system/tool overhead not present in `messages` (e.g. provider usage),
  // without double-counting projected media tokens.
  const externalOverheadTokens = Math.max(0, preTokenCount - projectedBlockTokens);
  const effectiveMaxTokens = Math.max(0, Math.floor(input.maxTokens) - externalOverheadTokens);
  const keepRecentCount = Math.max(1, input.messages.length - safeCutoff);
  const planned = shedContextBeforeCompaction(blocks, {
    maxTokens: effectiveMaxTokens,
    keepRecentTurns: keepRecentCount,
  });

  if (planned.thinkingBlocksDropped === 0 && planned.mediaBlobsSpilled === 0) {
    return {
      messages: [...input.messages],
      shedMessageIndices: [],
      mediaTokensSavedByMessageIndex: new Map(),
      thinkingBlocksDropped: 0,
      mediaBlobsSpilled: 0,
      messagesTouched: 0,
      preTokenCount,
      postTokenCount: preTokenCount,
      tokensSaved: 0,
      stillExceedsBudget: preTokenCount > input.maxTokens,
    };
  }

  const nextMessages = [...input.messages];
  const shedMessageIndices: number[] = [];
  const mediaTokensSavedByMessageIndex = new Map<number, number>();
  let thinkingBlocksDropped = 0;
  let mediaBlobsSpilled = 0;
  let thinkingTokensSaved = 0;
  let mediaTokensSaved = 0;

  for (let i = 0; i < safeCutoff; i += 1) {
    const meta = metas[i]!;
    const original = input.messages[i]!;
    const shedBlock = planned.messages[i];
    if (!shedBlock || !Array.isArray(original.content)) continue;

    const dropThinking = meta.canShedThinking && shedBlock.thinking === undefined;
    const spillMedia = meta.mediaRefs.length > 0 && shedBlock.mediaHandles === undefined;
    if (!dropThinking && !spillMedia) continue;

    const spilledByIndex = new Map(meta.mediaRefs.map((ref) => [ref.blockIndex, ref]));
    const nextContent: ModelMessageContentBlock[] = [];
    let msgMediaSaved = 0;
    for (let bIdx = 0; bIdx < original.content.length; bIdx += 1) {
      const block = original.content[bIdx]!;
      if (dropThinking && isSheddableReasoningBlock(block)) {
        thinkingBlocksDropped += 1;
        continue;
      }
      const spilledRef = spillMedia ? spilledByIndex.get(bIdx) : undefined;
      if (spilledRef) {
        mediaBlobsSpilled += 1;
        const savedForBlock = Math.max(0, spilledRef.approxTokens - SPILLED_MEDIA_STUB_TOKENS);
        mediaTokensSaved += savedForBlock;
        msgMediaSaved += savedForBlock;
        nextContent.push({
          type: "text",
          text: `[spilled-media:${spilledRef.id} (${spilledRef.mimeType})]`,
        });
        continue;
      }
      nextContent.push(cloneContentBlock(block));
    }

    if (nextContent.length === 0) continue;
    const nextMsg = {
      ...original,
      content: nextContent as ModelMessageContent,
    };
    if (dropThinking) {
      thinkingTokensSaved += Math.max(
        0,
        estimateMessageTokens([original]) - estimateMessageTokens([nextMsg]),
      );
    }
    if (msgMediaSaved > 0) {
      mediaTokensSavedByMessageIndex.set(i, msgMediaSaved);
    }
    nextMessages[i] = nextMsg;
    shedMessageIndices.push(i);
  }

  const afterMessageTokens = estimateMessageTokens(nextMessages);
  const rawTokensSaved = thinkingTokensSaved + mediaTokensSaved;
  const postTokenCount = Math.max(afterMessageTokens, preTokenCount - rawTokensSaved);
  const tokensSaved = Math.max(0, preTokenCount - postTokenCount);

  return {
    messages: nextMessages,
    shedMessageIndices,
    mediaTokensSavedByMessageIndex,
    thinkingBlocksDropped,
    mediaBlobsSpilled,
    messagesTouched: shedMessageIndices.length,
    preTokenCount,
    postTokenCount,
    tokensSaved,
    stillExceedsBudget: postTokenCount > input.maxTokens,
  };
}
