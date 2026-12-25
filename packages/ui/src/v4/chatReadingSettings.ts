// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

export type MessageOrder = "oldest-first" | "newest-first";
export type ComposerSize = "compact" | "comfortable" | "tall";

export interface ChatReadingSettings {
  messageOrder: MessageOrder;
  composerSize: ComposerSize;
  /** Reading width: the app's default, Fit to pane, or a width in characters. */
  readingWidth: "default" | "fit" | number;
  /** Hide intermediate tool-call blocks while keeping replies, visual cards, and pending approvals visible. */
  hideToolCalls?: boolean;
}

export const DEFAULT_CHAT_READING_SETTINGS: ChatReadingSettings = {
  messageOrder: "oldest-first",
  composerSize: "comfortable",
  readingWidth: "default",
};

export const READING_WIDTH_RANGE_CH = { min: 60, max: 140 } as const;

/** Validate untrusted stored settings; unknown or out-of-range values fall back, other fields are kept. */
export function normalizeChatReadingSettings(value: unknown): ChatReadingSettings {
  const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const order = record.messageOrder === "newest-first" ? "newest-first" : "oldest-first";
  const size =
    record.composerSize === "compact" || record.composerSize === "tall"
      ? record.composerSize
      : "comfortable";
  const width = record.readingWidth;
  const readingWidth: ChatReadingSettings["readingWidth"] =
    width === "fit"
      ? "fit"
      : typeof width === "number" && Number.isFinite(width)
        ? Math.min(READING_WIDTH_RANGE_CH.max, Math.max(READING_WIDTH_RANGE_CH.min, Math.round(width)))
        : "default";
  return {
    messageOrder: order,
    composerSize: size,
    readingWidth,
    ...(record.hideToolCalls === true ? { hideToolCalls: true } : {}),
  };
}

export function orderMessages<T>(rows: readonly T[], order: MessageOrder): T[] {
  return order === "newest-first" ? [...rows].reverse() : [...rows];
}

/** CSS max-width for the transcript column; null leaves the app's own width alone, Fit to pane removes the cap. */
export function readingWidthCss(settings: ChatReadingSettings): string | null {
  if (settings.readingWidth === "default") return null;
  return settings.readingWidth === "fit" ? "none" : `${settings.readingWidth}ch`;
}

/** Composer input heights for a size. */
export function composerHeights(size: ComposerSize): { min: string; max: string } {
  return size === "compact"
    ? { min: "2rem", max: "6rem" }
    : size === "tall"
      ? { min: "6rem", max: "20rem" }
      : { min: "2.5rem", max: "10rem" };
}
