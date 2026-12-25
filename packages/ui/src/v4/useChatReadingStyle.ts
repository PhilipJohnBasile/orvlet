// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useEffect } from "react";
import { useChatReadingStore } from "@/store/chatReadingStore.js";
import { composerHeights, readingWidthCss } from "@/v4/chatReadingSettings.js";

/** Applies the chat reading width and composer size to the document (specs/chat-reading-settings.md). */
export function useChatReadingStyle(): void {
  const reading = useChatReadingStore((state) => state.reading);
  useEffect(() => {
    const root = document.documentElement;
    const width = readingWidthCss(reading);
    if (width === null) {
      root.removeAttribute("data-chat-reading-width");
      root.style.removeProperty("--chat-reading-width");
    } else {
      root.setAttribute("data-chat-reading-width", reading.readingWidth === "fit" ? "fit" : "custom");
      root.style.setProperty("--chat-reading-width", width);
    }
    const heights = composerHeights(reading.composerSize);
    root.style.setProperty("--composer-min-h", heights.min);
    root.style.setProperty("--composer-max-h", heights.max);
  }, [reading]);
}
