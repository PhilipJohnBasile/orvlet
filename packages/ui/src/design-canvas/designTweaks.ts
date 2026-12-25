// Generated adjustment sliders (specs/design-mode.md, row 2891): the agent declares 3-6 controls inside the prototype as CSS custom
// properties plus a JSON manifest in `<script type="application/json" id="orvlet-tweaks">` (a data block, never executed) or in a
// `<!-- orvlet-tweaks: [...] -->` comment. Pure parsing, validation, sanitising and the rewrite that "Keep" writes back to the file.

export type TweakControl =
  | { id: string; label: string; type: "color"; cssVar: string; default: string }
  | { id: string; label: string; type: "range"; cssVar: string; default: number; min: number; max: number; step: number; unit: string }
  | { id: string; label: string; type: "select"; cssVar: string; default: string; options: string[] };

export type TweakValue = string | number;

export const MIN_TWEAKS = 3;
export const MAX_TWEAKS = 6;
const VAR_RE = /^--[a-z0-9-]+$/u;
const ID_RE = /^[a-z0-9_-]{1,40}$/iu;
const COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu;
const UNIT_RE = /^(?:px|rem|em|%|vw|vh|deg|ms|s)?$/u;
const OPTION_RE = /^[A-Za-z0-9 ,.%#()_/-]{1,60}$/u;
const SCRIPT_RE = /<script\b[^>]*\bid=["']orvlet-tweaks["'][^>]*>([\s\S]*?)<\/script>/iu;
const COMMENT_RE = /<!--\s*orvlet-tweaks:\s*([\s\S]*?)-->/iu;

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseControl(raw: unknown): TweakControl | null {
  if (typeof raw !== "object" || raw === null) return null;
  const item = raw as Record<string, unknown>;
  const id = item.id;
  const cssVar = item.var;
  if (typeof id !== "string" || !ID_RE.test(id) || typeof cssVar !== "string" || !VAR_RE.test(cssVar)) return null;
  const label = typeof item.label === "string" && item.label.trim() ? item.label.trim().slice(0, 40) : id;
  if (item.type === "color") {
    return typeof item.default === "string" && COLOR_RE.test(item.default) ? { id, label, type: "color", cssVar, default: item.default.toLowerCase() } : null;
  }
  if (item.type === "range") {
    const { min, max } = item;
    if (!finite(min) || !finite(max) || min >= max || !finite(item.default)) return null;
    const unit = typeof item.unit === "string" ? item.unit : "";
    if (!UNIT_RE.test(unit)) return null;
    const step = finite(item.step) && item.step > 0 ? item.step : max - min > 20 ? 1 : (max - min) / 100;
    return { id, label, type: "range", cssVar, default: Math.min(max, Math.max(min, item.default)), min, max, step, unit };
  }
  if (item.type === "select") {
    const options = Array.isArray(item.options) ? item.options.filter((o): o is string => typeof o === "string" && OPTION_RE.test(o)).slice(0, 12) : [];
    if (options.length < 2 || typeof item.default !== "string" || !options.includes(item.default)) return null;
    return { id, label, type: "select", cssVar, default: item.default, options };
  }
  return null;
}

/** The raw manifest JSON text and where the file declares it, or null. */
function findManifest(html: string): { json: string; match: RegExpExecArray } | null {
  const match = SCRIPT_RE.exec(html) ?? COMMENT_RE.exec(html);
  return match?.[1] !== undefined ? { json: match[1], match } : null;
}

/** Valid controls from the prototype's manifest; empty unless there are 3 to 6 valid, uniquely identified controls. */
export function parseTweakManifest(html: string): TweakControl[] {
  const found = findManifest(html);
  if (!found) return [];
  let data: unknown;
  try {
    data = JSON.parse(found.json.trim());
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const controls: TweakControl[] = [];
  for (const entry of data.slice(0, MAX_TWEAKS)) {
    const control = parseControl(entry);
    if (control && !controls.some((c) => c.id === control.id || c.cssVar === control.cssVar)) controls.push(control);
  }
  return controls.length >= MIN_TWEAKS ? controls : [];
}

/** The sanitised CSS value for a control, or null when the proposed value is not acceptable. */
export function tweakCssValue(control: TweakControl, value: TweakValue): string | null {
  if (control.type === "color") return typeof value === "string" && COLOR_RE.test(value) ? value.toLowerCase() : null;
  if (control.type === "range") {
    const n = typeof value === "number" ? value : Number(value);
    return Number.isFinite(n) ? `${Math.min(control.max, Math.max(control.min, n))}${control.unit}` : null;
  }
  return typeof value === "string" && control.options.includes(value) ? value : null;
}

export function defaultTweakValues(controls: readonly TweakControl[]): Record<string, TweakValue> {
  return Object.fromEntries(controls.map((control) => [control.id, control.default]));
}

/** The guest script that sets the variables; contains only sanitised values and validated names. */
export function buildTweakApplyScript(controls: readonly TweakControl[], values: Readonly<Record<string, TweakValue>>): string {
  const pairs: Array<[string, string]> = [];
  for (const control of controls) {
    const css = tweakCssValue(control, values[control.id] ?? control.default);
    if (css !== null) pairs.push([control.cssVar, css]);
  }
  return `(${JSON.stringify(pairs)}).forEach(([n, v]) => document.documentElement.style.setProperty(n, v)); true`;
}

/** The guest script that removes the live overrides so the file's own values show again. */
export function buildTweakResetScript(controls: readonly TweakControl[]): string {
  return `(${JSON.stringify(controls.map((control) => control.cssVar))}).forEach((n) => document.documentElement.style.removeProperty(n)); true`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Writes the chosen values into the file: the manifest defaults and each variable's declaration in the `:root` block (added in a new
 * `:root` style block when the page did not declare it). Returns the new HTML; unchanged controls are left as they are.
 */
export function applyTweaksToHtml(html: string, controls: readonly TweakControl[], values: Readonly<Record<string, TweakValue>>): string {
  const chosen = controls.flatMap((control) => {
    const css = tweakCssValue(control, values[control.id] ?? control.default);
    return css === null ? [] : [{ control, css, value: control.type === "range" ? Number(values[control.id] ?? control.default) : css }];
  });
  let out = html;
  const found = findManifest(out);
  if (found) {
    try {
      const data = JSON.parse(found.json.trim()) as Array<Record<string, unknown>>;
      for (const entry of data) {
        const hit = chosen.find((c) => c.control.id === entry.id);
        if (hit) entry.default = hit.control.type === "range" ? Math.min(hit.control.max, Math.max(hit.control.min, Number(hit.value))) : hit.css;
      }
      const next = `\n${JSON.stringify(data, null, 2)}\n`;
      out = out.slice(0, found.match.index) + found.match[0].replace(found.json, () => next) + out.slice(found.match.index + found.match[0].length);
    } catch {
      // A manifest that cannot be rewritten is left as it was; the :root values below still carry the choice.
    }
  }
  const missing: string[] = [];
  for (const { control, css } of chosen) {
    const decl = new RegExp(`(:root\\s*\\{[^}]*?${escapeRegExp(control.cssVar)}\\s*:\\s*)[^;}]+`, "u");
    if (decl.test(out)) out = out.replace(decl, (_all, head: string) => `${head}${css}`);
    else missing.push(`${control.cssVar}:${css}`);
  }
  if (missing.length > 0) {
    const block = `<style>:root{${missing.join(";")}}</style>`;
    out = /<\/head>/iu.test(out) ? out.replace(/<\/head>/iu, () => `${block}</head>`) : `${block}${out}`;
  }
  return out;
}
