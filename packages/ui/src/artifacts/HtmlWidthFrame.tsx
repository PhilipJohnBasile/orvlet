// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Width switch around the HTML artifact's sandboxed page (specs/artifacts.md, "Width presets"). The
// page stays in its own webview partition; only its frame is sized and scaled here.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button.js";
import {
  HTML_WIDTH_PRESETS,
  HTML_WIDTH_STORAGE_KEY,
  htmlFrameGeometry,
  readHtmlWidthPreset,
  type HtmlWidthPreset,
} from "@/artifacts/htmlWidthPresets.js";

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** `enabled` is false for artifacts that are not HTML pages: the children render unchanged. */
export function HtmlWidthFrame({ children, enabled }: { children: ReactNode; enabled: boolean }) {
  const [preset, setPreset] = useState<HtmlWidthPreset>(() => readHtmlWidthPreset(storage()));
  const [size, setSize] = useState({ width: 0, height: 0 });
  const paneRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const element = paneRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const choose = (next: HtmlWidthPreset) => {
    setPreset(next);
    try {
      storage()?.setItem(HTML_WIDTH_STORAGE_KEY, next);
    } catch {
      // A convenience only.
    }
  };
  if (!enabled) return <>{children}</>;
  const geometry = htmlFrameGeometry(preset, size.width, size.height);
  const measured = size.width > 0;
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="html-width-frame" data-html-width-preset={preset}>
      <div role="group" aria-label="Preview width" className="flex shrink-0 items-center gap-1 border-b border-border px-3 py-1">
        {HTML_WIDTH_PRESETS.map((entry) => (
          <Button
            key={entry.id}
            type="button"
            size="sm"
            variant={preset === entry.id ? "secondary" : "ghost"}
            aria-pressed={preset === entry.id}
            className="h-6 px-2"
            data-testid={`html-width-${entry.id}`}
            onClick={() => choose(entry.id)}
          >
            {entry.label}
          </Button>
        ))}
      </div>
      <div ref={paneRef} className="relative min-h-0 flex-1 overflow-hidden bg-surface-hover">
        <div
          data-html-frame=""
          style={
            measured
              ? {
                  width: geometry.width,
                  height: geometry.height,
                  transform: geometry.scale < 1 ? `scale(${geometry.scale})` : undefined,
                  transformOrigin: "top left",
                  marginInline: geometry.scale === 1 && geometry.width < size.width ? "auto" : undefined,
                }
              : { width: "100%", height: "100%" }
          }
        >
          {children}
        </div>
      </div>
    </div>
  );
}
