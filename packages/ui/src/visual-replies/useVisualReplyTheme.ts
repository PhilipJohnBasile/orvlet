// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Reactive hook observing Orvlet's live appearance (`.dark` class and root CSS custom properties)
// so sandboxed visual replies stay in sync when the user switches themes.
import { useEffect, useState } from "react";
import { readLiveVisualReplyTheme, type VisualReplyTheme } from "@/lib/visualReplies.js";

function themeSignature(theme: VisualReplyTheme): string {
  return `${theme.appearance}:${JSON.stringify(theme.variables)}`;
}

export function useVisualReplyTheme(): VisualReplyTheme {
  const [theme, setTheme] = useState<VisualReplyTheme>(() => readLiveVisualReplyTheme());

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const refresh = () => {
      const next = readLiveVisualReplyTheme();
      setTheme((current) => (themeSignature(current) === themeSignature(next) ? current : next));
    };
    const observer = new MutationObserver(refresh);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        "class",
        "style",
        "data-theme",
        "data-theme-appearance",
        "data-color-theme",
        "data-accent",
        "data-contrast",
      ],
    });
    return () => observer.disconnect();
  }, []);

  return theme;
}
