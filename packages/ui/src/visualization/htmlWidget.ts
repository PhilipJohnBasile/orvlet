// Model-authored HTML widgets (specs/inline-visualization.md, "HTML widgets"). Pure helpers: the
// widget itself only ever runs in the artifact sandbox webview.
import { computeArtifactVersionHash, sha256Hex } from "@/artifacts/artifactBytes.js";

export const HTML_WIDGET_MAX_BYTES = 512 * 1024;
export const HTML_WIDGET_DEFAULT_HEIGHT = 360;
export const HTML_WIDGET_MIN_HEIGHT = 120;
export const HTML_WIDGET_MAX_HEIGHT = 800;
export const HTML_WIDGET_MAX_LIVE = 6;

const WIDGET_LANGUAGES = new Set(["html-widget", "widget"]);

export function isHtmlWidgetLanguage(language: string): boolean {
  return WIDGET_LANGUAGES.has(language.trim().toLowerCase());
}

export interface HtmlWidgetSource {
  html: string;
  height: number;
  title: string;
  bytes: number;
}

export type HtmlWidgetParse = { ok: true; widget: HtmlWidgetSource } | { ok: false; reason: string };

/**
 * The body is one HTML document. An optional first-line comment sets the size and title:
 * `<!-- widget height=480 title="Sales by region" -->`.
 */
export function parseHtmlWidget(source: string): HtmlWidgetParse {
  const bytes = new TextEncoder().encode(source).byteLength;
  if (bytes > HTML_WIDGET_MAX_BYTES) {
    return { ok: false, reason: `This widget is larger than ${HTML_WIDGET_MAX_BYTES / 1024} KiB and is shown as source.` };
  }
  if (!source.trim()) return { ok: false, reason: "The widget is empty." };
  let height = HTML_WIDGET_DEFAULT_HEIGHT;
  let title = "Widget";
  const header = /^\s*<!--\s*widget\b([^>]*?)-->/i.exec(source);
  if (header?.[1]) {
    const heightMatch = /\bheight\s*=\s*"?(\d{1,5})"?/i.exec(header[1]);
    if (heightMatch?.[1]) {
      height = Math.min(HTML_WIDGET_MAX_HEIGHT, Math.max(HTML_WIDGET_MIN_HEIGHT, Number(heightMatch[1])));
    }
    const titleMatch = /\btitle\s*=\s*"([^"]{1,120})"/i.exec(header[1]);
    if (titleMatch?.[1]?.trim()) title = titleMatch[1].trim();
  }
  return { ok: true, widget: { html: source, height, title, bytes } };
}

/** Widgets get their own origin per task, separate from the task's artifacts and other tasks. */
export async function htmlWidgetScopeKey(workspaceKey: string, taskId: string): Promise<string> {
  return `w-${(await sha256Hex(`widget\0${workspaceKey}\0${taskId}`)).slice(0, 24)}`;
}

export interface HtmlWidgetMountRequest {
  scopeKey: string;
  versionHash: string;
  entry: string;
  files: Array<{ path: string; data: Uint8Array }>;
}

export async function buildHtmlWidgetMount(
  widget: HtmlWidgetSource,
  scope: { workspaceKey: string; taskId: string },
): Promise<HtmlWidgetMountRequest> {
  const files = [{ path: "index.html", data: new TextEncoder().encode(widget.html) }];
  return {
    scopeKey: await htmlWidgetScopeKey(scope.workspaceKey, scope.taskId),
    versionHash: await computeArtifactVersionHash("index.html", files),
    entry: "index.html",
    files,
  };
}

/**
 * At most `HTML_WIDGET_MAX_LIVE` widgets run at once in a window. Running another one stops the
 * one that started first; the stopped widget shows "Run widget" again.
 */
export class HtmlWidgetSlots {
  private readonly live: string[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(private readonly max = HTML_WIDGET_MAX_LIVE) {}

  isLive(id: string): boolean {
    return this.live.includes(id);
  }

  /** Takes a slot when one is free; with `force`, stops the oldest widget to make room. */
  acquire(id: string, force = false): boolean {
    if (this.live.includes(id)) return true;
    if (this.live.length >= this.max) {
      if (!force) return false;
      this.live.shift();
    }
    this.live.push(id);
    this.emit();
    return true;
  }

  release(id: string): void {
    const index = this.live.indexOf(id);
    if (index < 0) return;
    this.live.splice(index, 1);
    this.emit();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

export const htmlWidgetSlots = new HtmlWidgetSlots();
