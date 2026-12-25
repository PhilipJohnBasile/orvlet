"use client";

import { createLazyMermaidPlugin, type MermaidConfig } from "@/lib/lazyMermaidPlugin.js";
import { Loader2Icon, TriangleAlertIcon, WrenchIcon } from "lucide-react";
import type { HTMLAttributes, PointerEvent as ReactPointerEvent } from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useHtmlWidgetScope } from "@/visualization/HtmlWidgetBlock.js";
import {
  diagramTransformCss,
  IDENTITY_DIAGRAM_TRANSFORM,
  panDiagram,
  zoomDiagramAtPoint,
  type DiagramViewportTransform,
} from "@/lib/diagramViewport.js";
import { extractMermaidLinks } from "@/lib/mermaidLinks.js";
import { MermaidLinkList } from "@/components/ai-elements/mermaid-link-list.js";
import { firstMermaidErrorLine } from "@/lib/mermaidError.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import type { Theme } from "@/useTheme.js";
import { resolveTheme } from "@/useTheme.js";
import { SandboxedSvgImage } from "@/visualization/ChartBlock.js";

// "invalid" (row 2174): the source failed strict parsing; errorLine is the parser's first
// line, or null for an empty block (not an error, just nothing to draw).
type MermaidRenderState =
  | { status: "loading" }
  | { status: "ready"; svg: string }
  | { status: "invalid"; errorLine: string | null };

export interface MermaidBlockProps extends HTMLAttributes<HTMLDivElement> {
  code: string;
  /**
   * The theme subject (store closed isolation: provided by the caller from the upper-level state.
   * Defaults to "system" to follow the operating system; for old call sites, remove the code at the bottom.
   */
  theme?: Theme;
  onOpenPreview?: () => void;
  onPreviewSvgChange?: (svg: string | null) => void;
}

const mermaidPlugin = createLazyMermaidPlugin();
let mermaidRenderQueue = Promise.resolve();
const MERMAID_COLOR_CANVAS_SENTINEL = "#010203";

// Mermaid's underlying khroma analyzer does not support Tailwind v4's commonly used oklab/color-mix results.
// First, let the browser analyze the theme token, then convert it through canvas to traditional rgb/rgba, avoiding passing modern CSS colors directly to Mermaid.
// Web Remote startup tests only provide a minimal document mock; in SSR/non-prerender environments there may be no DOM factory.
// Colour integration is an enhancement; the MessageResponse static imports must not be allowed to break in these environments.
const canCreateDomElements =
  typeof document !== "undefined" && typeof document.createElement === "function";
const mermaidColorResolverEl: HTMLSpanElement | null = canCreateDomElements
  ? document.createElement("span")
  : null;
const mermaidColorNormalizeCtx: CanvasRenderingContext2D | null = (() => {
  if (!canCreateDomElements) {
    return null;
  }

  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (ctx) {
    ctx.globalCompositeOperation = "copy";
  }
  return ctx;
})();

function enqueueMermaidRender<T>(task: () => Promise<T>): Promise<T> {
  const run = mermaidRenderQueue.then(task, task);
  mermaidRenderQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function hashMermaidCode(code: string): string {
  let hash = 2166136261;
  for (let index = 0; index < code.length; index += 1) {
    hash ^= code.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }

  return (hash >>> 0).toString(36);
}

function normalizeCssColorForMermaid(raw: string, fallback: string): string {
  if (!raw || !mermaidColorResolverEl || !mermaidColorNormalizeCtx || !document.body) {
    return raw || fallback;
  }

  try {
    document.body.appendChild(mermaidColorResolverEl);
    mermaidColorResolverEl.style.color = "";
    mermaidColorResolverEl.style.color = raw;
    const resolved = getComputedStyle(mermaidColorResolverEl).color;
    if (!resolved) {
      return fallback;
    }

    mermaidColorNormalizeCtx.clearRect(0, 0, 1, 1);
    mermaidColorNormalizeCtx.fillStyle = MERMAID_COLOR_CANVAS_SENTINEL;
    const sentinelFillStyle = mermaidColorNormalizeCtx.fillStyle;
    mermaidColorNormalizeCtx.fillStyle = resolved;
    // If canvas does not support the fillStyle colour format, they stop at the guard and return directly; Mermaid-safe colours can be parsed.
    if (mermaidColorNormalizeCtx.fillStyle === sentinelFillStyle) {
      return fallback;
    }

    mermaidColorNormalizeCtx.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, a = 255] = mermaidColorNormalizeCtx.getImageData(0, 0, 1, 1).data;
    const roundedAlpha = +(a / 255).toFixed(3);
    return roundedAlpha >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${roundedAlpha})`;
  } catch {
    return fallback;
  } finally {
    mermaidColorResolverEl.remove();
  }
}

function resolveCssColor(variableName: string, fallback: string): string {
  if (typeof document === "undefined" || !document.body) {
    return fallback;
  }

  const probe = document.createElement("span");
  probe.style.color = `var(${variableName})`;
  probe.style.pointerEvents = "none";
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  document.body.appendChild(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();

  return normalizeCssColorForMermaid(color, fallback);
}

function createMermaidConfig(resolvedTheme: "light" | "dark"): MermaidConfig {
  const background = resolveCssColor(
    "--color-card",
    resolvedTheme === "dark" ? "#18181b" : "#ffffff",
  );
  const surface = resolveCssColor(
    "--color-surface",
    resolvedTheme === "dark" ? "#27272a" : "#f4f4f5",
  );
  const accent = resolveCssColor(
    "--color-accent",
    resolvedTheme === "dark" ? "#1f2937" : "#f0f9ff",
  );
  const text = resolveCssColor(
    "--color-foreground",
    resolvedTheme === "dark" ? "#f4f4f5" : "#27272a",
  );
  const subtleText = resolveCssColor(
    "--color-foreground-subtle",
    resolvedTheme === "dark" ? "#a1a1aa" : "#52525b",
  );
  const border = resolveCssColor(
    "--color-border",
    resolvedTheme === "dark" ? "#3f3f46" : "#d4d4d8",
  );

  return {
    fontFamily: "ui-sans-serif, system-ui, sans-serif",
    securityLevel: "strict",
    startOnLoad: false,
    suppressErrorRendering: true,
    theme: "base",
    themeVariables: {
      actorBkg: background,
      actorBorder: border,
      actorTextColor: text,
      background,
      lineColor: subtleText,
      mainBkg: background,
      nodeBorder: border,
      noteBkgColor: accent,
      noteTextColor: text,
      primaryBorderColor: border,
      primaryColor: surface,
      primaryTextColor: text,
      secondaryBorderColor: border,
      secondaryColor: accent,
      secondaryTextColor: text,
      signalColor: subtleText,
      signalTextColor: text,
      tertiaryBorderColor: border,
      tertiaryColor: background,
      tertiaryTextColor: text,
      textColor: text,
    },
  };
}

function resolveBrowserTheme(theme: Theme): "light" | "dark" {
  if (typeof window === "undefined") {
    return theme === "dark" || theme === "orvlet-dark" || theme === "dim" || theme === "orvlet-dim"
      ? "dark"
      : "light";
  }

  return resolveTheme(theme) === "light" ? "light" : "dark";
}

function useSystemThemeRevision(theme: Theme): number {
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const handleChange = () => setRevision((current) => current + 1);
    const cleanups: Array<() => void> = [];

    if (theme === "system" && typeof window.matchMedia === "function") {
      const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
      if (typeof mediaQuery.addEventListener === "function") {
        mediaQuery.addEventListener("change", handleChange);
        cleanups.push(() => mediaQuery.removeEventListener("change", handleChange));
      } else {
        mediaQuery.addListener(handleChange);
        cleanups.push(() => mediaQuery.removeListener(handleChange));
      }
    }

    if (typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
      const observer = new MutationObserver(handleChange);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: [
          "class",
          "style",
          "data-theme-appearance",
          "data-color-theme",
          "data-accent",
          "data-contrast",
        ],
      });
      cleanups.push(() => observer.disconnect());
    }

    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [theme]);

  return revision;
}

function normalizeMermaidRenderError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function MermaidBlock({
  code,
  className,
  theme = "system",
  onOpenPreview,
  onPreviewSvgChange,
  ...props
}: MermaidBlockProps) {
  const { intl } = useOrvletIntl();
  const widgetScope = useHtmlWidgetScope();
  const prepareDiagramRepair = widgetScope?.prepareDiagramRepair;
  const [repairStatus, setRepairStatus] = useState<"placed" | "failed" | null>(null);
  const [repairPending, setRepairPending] = useState(false);
  const systemThemeRevision = useSystemThemeRevision(theme);
  const renderIdPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const trimmedCode = code.trim();
  const resolvedTheme = resolveBrowserTheme(theme);
  const themeKey = `${theme}:${resolvedTheme}:${systemThemeRevision}`;
  const mermaidConfig = useMemo(
    () => createMermaidConfig(resolvedTheme),
    [resolvedTheme, themeKey],
  );
  const renderKey = useMemo(
    () => `${themeKey}:${hashMermaidCode(trimmedCode)}`,
    [themeKey, trimmedCode],
  );
  const [renderState, setRenderState] = useState<MermaidRenderState>({
    status: "loading",
  });
  const requestRepair = useCallback(async () => {
    if (!prepareDiagramRepair) return;
    const error = renderState.status === "invalid" ? renderState.errorLine : null;
    const text = [
      "The Mermaid diagram you sent did not parse, so Orvlet could not render it.",
      "",
      `Parser error: ${error ?? "the source is not valid Mermaid"}`,
      "",
      "```mermaid",
      code.trim(),
      "```",
      "",
      "Fix the syntax and send the corrected diagram.",
    ].join("\n");
    setRepairPending(true);
    const outcome = await prepareDiagramRepair(text);
    setRepairPending(false);
    setRepairStatus(outcome === "placed" ? "placed" : "failed");
  }, [code, prepareDiagramRepair, renderState]);
  // Inline pan/zoom (row 2236): transforms only the image inside the capped viewport, so the
  // block's height in the message never grows. Resets whenever the rendered diagram changes.
  const [transform, setTransform] = useState<DiagramViewportTransform>(IDENTITY_DIAGRAM_TRANSFORM);
  const viewportRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const links = useMemo(() => extractMermaidLinks(trimmedCode), [trimmedCode]);
  const readySvg = renderState.status === "ready" ? renderState.svg : null;
  useEffect(() => {
    setTransform(IDENTITY_DIAGRAM_TRANSFORM);
  }, [readySvg]);
  // Wheel zoom needs a non-passive listener to keep the page from scrolling while zooming.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !readySvg) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      const factor = Math.exp(-event.deltaY * 0.002);
      setTransform((current) =>
        zoomDiagramAtPoint(
          current,
          { x: event.clientX - rect.left, y: event.clientY - rect.top },
          current.scale * factor,
        ),
      );
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, [readySvg]);
  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    dragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  }, []);
  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    dragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    setTransform((current) => panDiagram(current, { x: dx, y: dy }));
  }, []);
  const handlePointerEnd = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
  }, []);

  useEffect(() => {
    let cancelled = false;

    if (!trimmedCode) {
      setRenderState({ status: "invalid", errorLine: null });
      onPreviewSvgChange?.(null);
      return;
    }

    setRenderState({ status: "loading" });
    onPreviewSvgChange?.(null);
    const renderId = `orvlet-mermaid-${renderIdPrefix}-${hashMermaidCode(renderKey)}`;

    void enqueueMermaidRender(async () => {
      const renderer = mermaidPlugin.getMermaid(mermaidConfig);
      return renderer.render(renderId, trimmedCode);
    })
      .then(({ svg }) => {
        if (!cancelled) {
          setRenderState({ status: "ready", svg });
          onPreviewSvgChange?.(svg);
        }
      })
      .catch((error: unknown) => {
        const message = normalizeMermaidRenderError(error);
        logger.debug("[MermaidBlock] Mermaid rendering failure", {
          error: message,
          codeLength: trimmedCode.length,
        });
        if (!cancelled) {
          // Strict validation (row 2174): a diagram that does not parse is never shown as a
          // silent text block pretending to be code — it carries the parser's first error line
          // above the source. Mid-stream partials pass through here too and flip to the diagram
          // as soon as a later render succeeds.
          setRenderState({ status: "invalid", errorLine: firstMermaidErrorLine(message) || null });
          onPreviewSvgChange?.(null);
        }
      });

    return () => {
      cancelled = true;
      onPreviewSvgChange?.(null);
    };
  }, [intl, mermaidConfig, onPreviewSvgChange, renderIdPrefix, renderKey, trimmedCode]);

  return (
    <div
      className={cn("group/mermaid relative min-h-32 w-full bg-card", className)}
      data-mermaid-block=""
      {...props}
    >
      <div
        className={cn(
          "p-3 text-foreground",
          // The ready viewport caps itself at min(60vh, 480px) and pans internally (row 2236);
          // loading and plaintext keep the plain scroll box.
          renderState.status === "ready" ? "overflow-hidden" : "max-h-[420px] overflow-auto",
        )}
      >
        {renderState.status === "loading" ? (
          <div className="flex min-h-28 items-center justify-center gap-2 text-foreground-subtle text-ui-base">
            <Loader2Icon className="size-4 animate-spin" />
            <span>{intl.formatMessage({ id: "codeBlock.mermaid.loading" })}</span>
          </div>
        ) : null}
        {renderState.status === "invalid" ? (
          <div data-mermaid-invalid="">
            {renderState.errorLine ? (
              <p className="mb-2 flex items-start gap-1.5 text-ui-sm text-foreground-subtle" role="note">
                <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {intl.formatMessage({ id: "codeBlock.mermaid.invalidTitle" })}{" "}
                  <span className="font-mono">{renderState.errorLine}</span>
                </span>
              </p>
            ) : null}
            <pre className="m-0 min-h-28 min-w-max bg-transparent font-mono text-foreground text-ui-base leading-relaxed">
              {code}
            </pre>
            {prepareDiagramRepair ? (
              <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-2">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={repairPending}
                  onClick={() => void requestRepair()}
                >
                  <WrenchIcon className="size-3.5" aria-hidden="true" />
                  {intl.formatMessage({ id: "codeBlock.mermaid.askToFix" })}
                </Button>
                <span className="text-ui-xs text-foreground-subtle" role="status">
                  {repairStatus === "placed"
                    ? intl.formatMessage({ id: "codeBlock.mermaid.fixPlaced" })
                    : repairStatus === "failed"
                      ? intl.formatMessage({ id: "codeBlock.mermaid.fixUnavailable" })
                      : intl.formatMessage({ id: "codeBlock.mermaid.fixDescription" })}
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
        {renderState.status === "ready" ? (
          // Shown as an image (specs/inline-visualization.md): the SVG runs no scripts and loads
          // nothing, whatever the diagram source contains. The viewport is capped at
          // min(60vh, 480px) (row 2236): short diagrams size to their image, tall ones clip and
          // pan/zoom inside; double-click still opens the fullscreen preview.
          <div
            ref={viewportRef}
            className="max-h-[min(60vh,480px)] cursor-grab touch-none select-none overflow-hidden active:cursor-grabbing"
            data-mermaid-viewport=""
            onDoubleClick={onOpenPreview}
            onPointerCancel={handlePointerEnd}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerEnd}
          >
            <div
              className="flex min-h-28 w-max min-w-full items-start justify-center"
              style={{ transform: diagramTransformCss(transform), transformOrigin: "0 0" }}
            >
              <SandboxedSvgImage
                svg={renderState.svg}
                title={intl.formatMessage({ id: "codeBlock.mermaid.ariaLabel" })}
              />
            </div>
          </div>
        ) : null}
      </div>
      {renderState.status === "ready" ? <MermaidLinkList links={links} /> : null}
    </div>
  );
}
