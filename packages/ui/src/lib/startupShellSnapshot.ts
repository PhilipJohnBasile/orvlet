/**
 * Cached startup shell (specs/standalone-desktop.md, "Startup").
 *
 * While the window's Local Host prepares storage, the renderer paints the app shell from a small, local
 * description of the last shell it showed: sidebar rows (project and task names, icons, selection fill),
 * the conversation frame, the header band and the composer box. The description is captured from the live
 * DOM using only positions, text and the design-system class tokens already on those elements, so it follows
 * the real sidebar without depending on its component structure. It stays in this window's renderer storage,
 * is never sent anywhere, and never contains chat transcripts or composer drafts.
 */

export const STARTUP_SHELL_SNAPSHOT_STORAGE_KEY = "orvlet:startup-shell-snapshot";
export const STARTUP_SHELL_SNAPSHOT_VERSION = 1;
/** A snapshot older than this is not shown; the empty skeleton is shown instead. */
export const STARTUP_SHELL_SNAPSHOT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export const MAX_ITEMS_PER_REGION = 240;
export const MAX_TEXT_LENGTH = 160;
export const MAX_ICON_SHAPES = 16;
const MAX_CLASS_TOKENS = 6;

export type StartupShellAnchor = "start" | "end";

export interface StartupShellIconShape {
  tag: "path" | "circle" | "rect" | "line" | "polyline" | "polygon" | "ellipse";
  attrs: Record<string, string>;
}

export interface StartupShellItem {
  kind: "text" | "icon" | "fill";
  /** Offsets in CSS px inside the region; `x` is measured from the right edge when `xAnchor` is "end". */
  x: number;
  y: number;
  w: number;
  h: number;
  xAnchor?: StartupShellAnchor;
  yAnchor?: StartupShellAnchor;
  text?: string;
  /** Design-system class tokens (typography, color, background, radius); validated on read. */
  classes?: string[];
  viewBox?: string;
  strokeWidth?: number;
  shapes?: StartupShellIconShape[];
}

export interface StartupShellRect {
  /** Insets in CSS px from the viewport (or parent region) edges. */
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface StartupShellSnapshot {
  version: typeof STARTUP_SHELL_SNAPSHOT_VERSION;
  savedAt: number;
  platform: "mac" | "web";
  sidebar: { widthPx: number; items: StartupShellItem[] } | null;
  frame: {
    rect: StartupShellRect;
    classes: string[];
    header: StartupShellItem[];
    composer: {
      /** Horizontal center as a fraction of the frame width, box width in px. */
      centerX: number;
      width: number;
      height: number;
      /** Either a fraction of the frame height for the top edge, or a bottom inset in px. */
      topRatio?: number;
      bottom?: number;
      classes: string[];
      items: StartupShellItem[];
      input: { x: number; y: number; w: number; h: number } | null;
    } | null;
  } | null;
}

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

const CLASS_TOKEN_PATTERNS: RegExp[] = [
  /^text-ui-(?:xl|lg|base|caption|sm|xs)$/,
  /^font-(?:normal|medium|semibold|bold)$/,
  /^text-(?:foreground(?:-[a-z]+)*|brand|primary|primary-foreground|muted-foreground|destructive|icon-[a-z]+)(?:\/\d{1,3})?$/,
  /^bg-(?:[a-z]+(?:-[a-z]+)*)(?:\/\d{1,3})?$/,
  /^rounded(?:-(?:none|xs|sm|md|lg|xl|2xl|3xl|full|\[\d{1,2}px\]))?$/,
  /^border(?:-(?:border|input|[a-z]+(?:-[a-z]+)*))?$/,
  /^(?:truncate|italic|uppercase|tracking-[a-z]+|opacity-\d{1,3}|shadow(?:-[a-z]+)?)$/,
];

export function isAllowedStartupShellClassToken(token: string): boolean {
  if (token.length > 48) return false;
  return CLASS_TOKEN_PATTERNS.some((pattern) => pattern.test(token));
}

export const ICON_ATTRS = new Set([
  "d",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "x",
  "y",
  "width",
  "height",
  "x1",
  "x2",
  "y1",
  "y2",
  "points",
]);
export const ICON_TAGS = new Set<StartupShellIconShape["tag"]>([
  "path",
  "circle",
  "rect",
  "line",
  "polyline",
  "polygon",
  "ellipse",
]);
export const ICON_ATTR_VALUE = /^[0-9eE.,\s+\-MmLlHhVvCcSsQqTtAaZz]{0,2048}$/;
export const VIEW_BOX = /^-?\d+(?:\.\d+)?(?: -?\d+(?:\.\d+)?){3}$/;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeClasses(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const classes = value
    .filter((token): token is string => typeof token === "string")
    .filter(isAllowedStartupShellClassToken)
    .slice(0, MAX_CLASS_TOKENS);
  return classes.length > 0 ? classes : undefined;
}

function sanitizeShapes(value: unknown): StartupShellIconShape[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const shapes: StartupShellIconShape[] = [];
  for (const raw of value.slice(0, MAX_ICON_SHAPES)) {
    if (!isRecord(raw) || typeof raw.tag !== "string" || !isRecord(raw.attrs)) continue;
    const tag = raw.tag as StartupShellIconShape["tag"];
    if (!ICON_TAGS.has(tag)) continue;
    const attrs: Record<string, string> = {};
    for (const [name, attrValue] of Object.entries(raw.attrs)) {
      if (ICON_ATTRS.has(name) && typeof attrValue === "string" && ICON_ATTR_VALUE.test(attrValue)) {
        attrs[name] = attrValue;
      }
    }
    shapes.push({ tag, attrs });
  }
  return shapes.length > 0 ? shapes : undefined;
}

function sanitizeItem(value: unknown): StartupShellItem | null {
  if (!isRecord(value)) return null;
  const { kind, x, y, w, h } = value;
  if (kind !== "text" && kind !== "icon" && kind !== "fill") return null;
  if (![x, y, w, h].every(isFiniteNumber)) return null;
  if ((w as number) <= 0 || (h as number) <= 0 || (w as number) > 10_000 || (h as number) > 10_000)
    return null;
  const item: StartupShellItem = {
    kind,
    x: Math.round(x as number),
    y: Math.round(y as number),
    // Round sizes up: a text box one subpixel narrower than its text would truncate it.
    w: Math.ceil(w as number),
    h: Math.ceil(h as number),
  };
  if (value.xAnchor === "end") item.xAnchor = "end";
  if (value.yAnchor === "end") item.yAnchor = "end";
  const classes = sanitizeClasses(value.classes);
  if (classes) item.classes = classes;
  if (kind === "text") {
    if (typeof value.text !== "string") return null;
    const text = value.text.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_LENGTH);
    if (!text) return null;
    item.text = text;
  }
  if (kind === "icon") {
    const shapes = sanitizeShapes(value.shapes);
    if (!shapes || typeof value.viewBox !== "string" || !VIEW_BOX.test(value.viewBox)) return null;
    item.shapes = shapes;
    item.viewBox = value.viewBox;
    if (isFiniteNumber(value.strokeWidth) && value.strokeWidth > 0 && value.strokeWidth < 8)
      item.strokeWidth = value.strokeWidth;
  }
  return item;
}

function sanitizeItems(value: unknown): StartupShellItem[] {
  if (!Array.isArray(value)) return [];
  const items: StartupShellItem[] = [];
  for (const raw of value) {
    if (items.length >= MAX_ITEMS_PER_REGION) break;
    const item = sanitizeItem(raw);
    if (item) items.push(item);
  }
  return items;
}

function sanitizeRect(value: unknown): StartupShellRect | null {
  if (!isRecord(value)) return null;
  const { left, top, right, bottom } = value;
  if (![left, top, right, bottom].every(isFiniteNumber)) return null;
  const values = [left, top, right, bottom] as number[];
  if (values.some((entry) => entry < 0 || entry > 2_000)) return null;
  return { left: values[0]!, top: values[1]!, right: values[2]!, bottom: values[3]! };
}

/**
 * Validates a stored snapshot. Anything unknown, oversized, too old or from another platform yields null,
 * which renders the neutral skeleton. Only allow-listed class tokens and icon geometry survive.
 */
export function parseStartupShellSnapshot(
  raw: string | null | undefined,
  context: { now: number; platform: StartupShellSnapshot["platform"] },
): StartupShellSnapshot | null {
  if (!raw || raw.length > 512_000) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.version !== STARTUP_SHELL_SNAPSHOT_VERSION) return null;
  if (!isFiniteNumber(value.savedAt)) return null;
  if (value.savedAt > context.now + 60_000) return null;
  if (context.now - value.savedAt > STARTUP_SHELL_SNAPSHOT_MAX_AGE_MS) return null;
  if (value.platform !== context.platform) return null;

  let sidebar: StartupShellSnapshot["sidebar"] = null;
  if (isRecord(value.sidebar) && isFiniteNumber(value.sidebar.widthPx)) {
    const widthPx = Math.round(value.sidebar.widthPx);
    if (widthPx >= 0 && widthPx <= 2_000) {
      sidebar = { widthPx, items: sanitizeItems(value.sidebar.items) };
    }
  }

  let frame: StartupShellSnapshot["frame"] = null;
  if (isRecord(value.frame)) {
    const rect = sanitizeRect(value.frame.rect);
    if (rect) {
      let composer: NonNullable<StartupShellSnapshot["frame"]>["composer"] = null;
      const rawComposer = value.frame.composer;
      if (
        isRecord(rawComposer) &&
        isFiniteNumber(rawComposer.centerX) &&
        isFiniteNumber(rawComposer.width) &&
        isFiniteNumber(rawComposer.height) &&
        rawComposer.centerX >= 0 &&
        rawComposer.centerX <= 1 &&
        rawComposer.width > 0 &&
        rawComposer.width <= 4_000 &&
        rawComposer.height > 0 &&
        rawComposer.height <= 2_000
      ) {
        const topRatio =
          isFiniteNumber(rawComposer.topRatio) &&
          rawComposer.topRatio >= 0 &&
          rawComposer.topRatio <= 1
            ? rawComposer.topRatio
            : undefined;
        const bottom =
          isFiniteNumber(rawComposer.bottom) && rawComposer.bottom >= 0 && rawComposer.bottom <= 2_000
            ? Math.round(rawComposer.bottom)
            : undefined;
        const input = isRecord(rawComposer.input) ? sanitizeItem({ kind: "fill", ...rawComposer.input }) : null;
        if (topRatio !== undefined || bottom !== undefined) {
          composer = {
            centerX: rawComposer.centerX,
            width: Math.round(rawComposer.width),
            height: Math.round(rawComposer.height),
            ...(topRatio !== undefined ? { topRatio } : { bottom }),
            classes: sanitizeClasses(rawComposer.classes) ?? [],
            items: sanitizeItems(rawComposer.items),
            input: input ? { x: input.x, y: input.y, w: input.w, h: input.h } : null,
          };
        }
      }
      frame = {
        rect,
        classes: sanitizeClasses(value.frame.classes) ?? [],
        header: sanitizeItems(value.frame.header),
        composer,
      };
    }
  }

  return {
    version: STARTUP_SHELL_SNAPSHOT_VERSION,
    savedAt: value.savedAt,
    platform: context.platform,
    sidebar,
    frame,
  };
}

// ---------------------------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------------------------

export function readStartupShellSnapshot(
  platform: StartupShellSnapshot["platform"],
  now: number = Date.now(),
): StartupShellSnapshot | null {
  try {
    return parseStartupShellSnapshot(
      window.localStorage.getItem(STARTUP_SHELL_SNAPSHOT_STORAGE_KEY),
      { now, platform },
    );
  } catch {
    return null;
  }
}

/** Drops the cached shell (it may show a deleted task's name); the next capture writes a new one. */
export function clearStartupShellSnapshot(): void {
  try {
    window.localStorage.removeItem(STARTUP_SHELL_SNAPSHOT_STORAGE_KEY);
  } catch {
    // Unavailable storage holds nothing to clear.
  }
}

export function writeStartupShellSnapshot(snapshot: StartupShellSnapshot): void {
  try {
    window.localStorage.setItem(STARTUP_SHELL_SNAPSHOT_STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Storage full or unavailable: the next start shows the neutral skeleton.
  }
}

// ---------------------------------------------------------------------------------------------
// Live shell reveal
// ---------------------------------------------------------------------------------------------

export interface LiveShellObservation {
  /** Milliseconds since the live shell (Root past its restore gate) first rendered. */
  elapsedMs: number;
  /** A workspace composer is mounted. */
  composerMounted: boolean;
  /** The workspace surface is not shown (settings only, or no workspace); nothing to wait for. */
  workspaceSurfaceAbsent: boolean;
  /** The live sidebar still shows a loading indicator. */
  sidebarLoading: boolean;
}

/** Longest time the cached shell covers a live shell that is still filling in. */
export const LIVE_SHELL_REVEAL_TIMEOUT_MS = 1_200;

/**
 * Decides when the cached shell overlay may be removed. The overlay is removed in one frame, once the live
 * shell shows the same kind of content (composer mounted, sidebar lists loaded), so the user never sees an
 * empty live sidebar after the cached one, nor both at the same time. A stuck live surface is revealed after
 * {@link LIVE_SHELL_REVEAL_TIMEOUT_MS} so it can show its own progress or errors.
 */
export function shouldRevealLiveShell(observation: LiveShellObservation): boolean {
  if (observation.elapsedMs >= LIVE_SHELL_REVEAL_TIMEOUT_MS) return true;
  if (observation.workspaceSurfaceAbsent) return true;
  return observation.composerMounted && !observation.sidebarLoading;
}

