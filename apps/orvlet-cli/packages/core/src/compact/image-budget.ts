// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Non-mutating wire image-budget eviction (`specs/qwen-execution-hardening.md` §13): keeps UMA
// memory flat across long multimodal/CUA sessions by replacing oldest excess `image`/`image_url`
// content parts with compact text placeholders while preserving the newest screenshots intact.

import type { ModelMessageContent, ModelMessageContentBlock } from "@orvlet/contracts";

export const DEFAULT_MAX_ACTIVE_IMAGE_URLS = 12;
export const DEFAULT_EVICTED_IMAGE_PLACEHOLDER = "[Earlier screenshot omitted to stay within image memory budget]";

export interface ImageBudgetMessageLike {
  readonly role: string;
  readonly content: ModelMessageContent;
}

export interface ImageBudgetResult<T extends ImageBudgetMessageLike> {
  readonly messages: T[];
  readonly totalImagesBefore: number;
  readonly evictedCount: number;
  readonly retainedCount: number;
}

function isImageContentPart(part: unknown): boolean {
  if (!part || typeof part !== "object" || Array.isArray(part)) return false;
  const type = (part as { type?: unknown }).type;
  return type === "image" || type === "image_url";
}

/**
 * Returns a wire-safe copy of `messages` with at most `maxImages` active `image`/`image_url`
 * blocks (keeping the newest `maxImages` images and replacing older ones with a placeholder).
 * Never mutates the caller's message array or persisted transcript history.
 */
export function enforceImageUrlBudget<T extends ImageBudgetMessageLike>(
  messages: readonly T[],
  options: {
    readonly maxImages?: number;
    readonly placeholder?: string;
  } = {},
): ImageBudgetResult<T> {
  const maxImages = Math.max(
    0,
    Number.isFinite(options.maxImages) ? Math.floor(options.maxImages!) : DEFAULT_MAX_ACTIVE_IMAGE_URLS,
  );
  const placeholder = options.placeholder ?? DEFAULT_EVICTED_IMAGE_PLACEHOLDER;

  const locations: Array<{ msgIndex: number; partIndex: number }> = [];
  for (let msgIndex = 0; msgIndex < messages.length; msgIndex += 1) {
    const content = messages[msgIndex]?.content;
    if (!Array.isArray(content)) continue;
    for (let partIndex = 0; partIndex < content.length; partIndex += 1) {
      if (isImageContentPart(content[partIndex])) {
        locations.push({ msgIndex, partIndex });
      }
    }
  }

  const totalImagesBefore = locations.length;
  if (totalImagesBefore <= maxImages) {
    return {
      messages: [...messages],
      totalImagesBefore,
      evictedCount: 0,
      retainedCount: totalImagesBefore,
    };
  }

  const evictCount = totalImagesBefore - maxImages;
  const evictByMessage = new Map<number, Set<number>>();
  for (let i = 0; i < evictCount; i += 1) {
    const loc = locations[i]!;
    let set = evictByMessage.get(loc.msgIndex);
    if (!set) {
      set = new Set<number>();
      evictByMessage.set(loc.msgIndex, set);
    }
    set.add(loc.partIndex);
  }

  const nextMessages = messages.map((message, msgIndex) => {
    const evictParts = evictByMessage.get(msgIndex);
    if (!evictParts || !Array.isArray(message.content)) return message;
    const nextContent: ModelMessageContentBlock[] = message.content.map((part, partIndex) =>
      evictParts.has(partIndex) ? { type: "text", text: placeholder } : part,
    );
    return {
      ...message,
      content: nextContent,
    };
  });

  return {
    messages: nextMessages,
    totalImagesBefore,
    evictedCount: evictCount,
    retainedCount: maxImages,
  };
}
