/**
 * Page-side annotation API (specs/browser-pane-refresh-2026-10.md, "Page-side annotation API",
 * row 1815). A website opened in the built-in browser can register selection targets, extra
 * selection metadata, preset annotation requests and custom preview controls. They appear when the
 * user annotates that page (Browser pane → Comment) and travel with the comment to the agent.
 * Pure: validation, the context a comment carries, and its text form. Everything a page registers is
 * untrusted data: it is bounded here, shown to the user, and sent to the agent only as quoted data.
 */

export const PAGE_ANNOTATION_REGISTER_CHANNEL = "orvlet:page-annotations-register";
export const PAGE_ANNOTATION_CONTROL_CHANNEL = "orvlet:page-annotations-control";

export const PAGE_ANNOTATION_LIMITS = {
  targets: 20,
  presets: 20,
  controls: 10,
  options: 20,
  metadata: 20,
  labelChars: 80,
  commentChars: 500,
  selectorChars: 300,
  valueChars: 200,
} as const;

export interface PageAnnotationTarget {
  id: string;
  label: string;
  /** A CSS selector for the region; resolved in the page when the user chooses the target. */
  selector: string;
}

export interface PageAnnotationPreset {
  id: string;
  label: string;
  /** Text put into the comment box; the user edits it before saving. */
  comment: string;
}

export type PageAnnotationControl =
  | { id: string; label: string; type: "toggle"; value: boolean }
  | { id: string; label: string; type: "select"; options: string[]; value: string };

export interface PageAnnotationRegistration {
  targets: PageAnnotationTarget[];
  metadata: Record<string, string>;
  presets: PageAnnotationPreset[];
  controls: PageAnnotationControl[];
}

export const EMPTY_PAGE_ANNOTATION_REGISTRATION: PageAnnotationRegistration = { targets: [], metadata: {}, presets: [], controls: [] };

const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/u;

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.replace(/\p{Cc}+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, max) : "";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Never throws: anything invalid is dropped, every list and string is bounded. */
export function sanitizePageAnnotationRegistration(raw: unknown): PageAnnotationRegistration {
  const input = record(raw);
  if (!input) return { targets: [], metadata: {}, presets: [], controls: [] };
  const L = PAGE_ANNOTATION_LIMITS;
  const seen = new Set<string>();
  const unique = (id: string): boolean => (seen.has(id) ? false : (seen.add(id), true));

  const targets: PageAnnotationTarget[] = [];
  for (const item of Array.isArray(input.targets) ? input.targets : []) {
    const entry = record(item);
    const id = text(entry?.id, 64);
    const label = text(entry?.label, L.labelChars);
    const selector = text(entry?.selector, L.selectorChars);
    if (entry && ID_PATTERN.test(id) && label && selector && unique(`t:${id}`)) targets.push({ id, label, selector });
    if (targets.length >= L.targets) break;
  }
  const presets: PageAnnotationPreset[] = [];
  for (const item of Array.isArray(input.presets) ? input.presets : []) {
    const entry = record(item);
    const id = text(entry?.id, 64);
    const label = text(entry?.label, L.labelChars);
    const comment = text(entry?.comment, L.commentChars);
    if (entry && ID_PATTERN.test(id) && label && comment && unique(`p:${id}`)) presets.push({ id, label, comment });
    if (presets.length >= L.presets) break;
  }
  const controls: PageAnnotationControl[] = [];
  for (const item of Array.isArray(input.controls) ? input.controls : []) {
    const entry = record(item);
    const id = text(entry?.id, 64);
    const label = text(entry?.label, L.labelChars);
    if (!entry || !ID_PATTERN.test(id) || !label || !unique(`c:${id}`)) continue;
    if (entry.type === "toggle") controls.push({ id, label, type: "toggle", value: entry.value === true });
    else if (entry.type === "select") {
      const options = [...new Set((Array.isArray(entry.options) ? entry.options : []).map((option) => text(option, L.valueChars)).filter(Boolean))].slice(0, L.options);
      if (options.length === 0) continue;
      const value = text(entry.value, L.valueChars);
      controls.push({ id, label, type: "select", options, value: options.includes(value) ? value : options[0]! });
    }
    if (controls.length >= L.controls) break;
  }
  const metadata: Record<string, string> = {};
  const meta = record(input.metadata) ?? {};
  for (const key of Object.keys(meta)) {
    const name = text(key, 64);
    const value = typeof meta[key] === "number" || typeof meta[key] === "boolean" ? String(meta[key]) : text(meta[key], L.valueChars);
    if (name && value && !(name in metadata)) metadata[name] = value;
    if (Object.keys(metadata).length >= L.metadata) break;
  }
  return { targets, metadata, presets, controls };
}

export function isEmptyPageAnnotationRegistration(registration: PageAnnotationRegistration): boolean {
  return registration.targets.length + registration.presets.length + registration.controls.length === 0 && Object.keys(registration.metadata).length === 0;
}

/** The registration data a comment carries to the agent. */
export interface PageAnnotationContext {
  target?: { id: string; label: string };
  preset?: { id: string; label: string };
  metadata?: Record<string, string>;
  /** Control id to its current value, as text. */
  controls?: Record<string, string>;
}

/** The context for a comment: the chosen target and preset, the page's metadata and its controls' values. */
export function buildPageAnnotationContext(
  registration: PageAnnotationRegistration,
  choice: { targetId?: string; presetId?: string } = {},
): PageAnnotationContext | undefined {
  const target = registration.targets.find((entry) => entry.id === choice.targetId);
  const preset = registration.presets.find((entry) => entry.id === choice.presetId);
  const context: PageAnnotationContext = {
    ...(target ? { target: { id: target.id, label: target.label } } : {}),
    ...(preset ? { preset: { id: preset.id, label: preset.label } } : {}),
    ...(Object.keys(registration.metadata).length > 0 ? { metadata: { ...registration.metadata } } : {}),
    ...(registration.controls.length > 0 ? { controls: Object.fromEntries(registration.controls.map((control) => [control.id, String(control.value)])) } : {}),
  };
  return Object.keys(context).length > 0 ? context : undefined;
}

/** Reads a context back from the composer text; invalid data reads as absent. */
export function parsePageAnnotationContext(raw: string): PageAnnotationContext | undefined {
  try {
    const parsed = record(JSON.parse(raw));
    if (!parsed) return undefined;
    const pick = (value: unknown) => {
      const entry = record(value);
      const id = text(entry?.id, 64);
      const label = text(entry?.label, PAGE_ANNOTATION_LIMITS.labelChars);
      return id && label ? { id, label } : undefined;
    };
    const strings = (value: unknown, max: number) => {
      const entry = record(value);
      if (!entry) return undefined;
      const out: Record<string, string> = {};
      for (const key of Object.keys(entry).slice(0, max)) {
        const name = text(key, 64);
        const val = text(entry[key], PAGE_ANNOTATION_LIMITS.valueChars);
        if (name && val) out[name] = val;
      }
      return Object.keys(out).length > 0 ? out : undefined;
    };
    const target = pick(parsed.target);
    const preset = pick(parsed.preset);
    const metadata = strings(parsed.metadata, PAGE_ANNOTATION_LIMITS.metadata);
    const controls = strings(parsed.controls, PAGE_ANNOTATION_LIMITS.controls);
    const context: PageAnnotationContext = { ...(target ? { target } : {}), ...(preset ? { preset } : {}), ...(metadata ? { metadata } : {}), ...(controls ? { controls } : {}) };
    return Object.keys(context).length > 0 ? context : undefined;
  } catch {
    return undefined;
  }
}

/** The JSON the composer text carries (inside a fenced block that cannot be closed from the data). */
export function formatPageAnnotationContext(context: PageAnnotationContext): string {
  return JSON.stringify(context).replace(/`/gu, "\\u0060");
}
