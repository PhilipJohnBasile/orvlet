// Quick-quote toolbar (specs/quick-quote-toolbar.md, row 2675): the surfaces where a text selection
// shows the small Quote / Translate / Ask menu, and the prompts those actions use. Pure: the UI
// reads the selection itself and appends to the task's composer; nothing here does I/O.

import { z } from "zod";

/** The Orvlet surfaces that can show the toolbar. A system-wide selection from another app is not
 * one of them: that path needs the Accessibility grant and is not part of this contract. */
export const QUICK_QUOTE_SURFACES = ["conversation", "files", "artifacts"] as const;
export type QuickQuoteSurface = (typeof QUICK_QUOTE_SURFACES)[number];

export const QUICK_QUOTE_MAX_CHARS = 8_000;

export const quickQuoteSurfacesSchema = z
  .array(z.enum(QUICK_QUOTE_SURFACES))
  .max(QUICK_QUOTE_SURFACES.length)
  .catch([]);

export const DEFAULT_QUICK_QUOTE_SURFACES: readonly QuickQuoteSurface[] = [...QUICK_QUOTE_SURFACES];

/** Stored value normalized to the known surfaces, de-duplicated, in the contract's order. */
export function normalizeQuickQuoteSurfaces(value: unknown): QuickQuoteSurface[] {
  if (!Array.isArray(value)) return [...DEFAULT_QUICK_QUOTE_SURFACES];
  const chosen = new Set(value.filter((entry): entry is QuickQuoteSurface =>
    (QUICK_QUOTE_SURFACES as readonly unknown[]).includes(entry),
  ));
  return QUICK_QUOTE_SURFACES.filter((surface) => chosen.has(surface));
}

export function quickQuoteEnabledFor(
  surfaces: readonly QuickQuoteSurface[] | undefined,
  surface: QuickQuoteSurface,
): boolean {
  return (surfaces ?? DEFAULT_QUICK_QUOTE_SURFACES).includes(surface);
}

/** The surface whose marker contains both selection endpoints, or null. */
type SurfaceNode = {
  closest(selector: string): { getAttribute(name: string): string | null } | null;
};

export function quickQuoteSurfaceOf(start: SurfaceNode, end: SurfaceNode): QuickQuoteSurface | null {
  const startSurface = start.closest("[data-quick-quote-surface]")?.getAttribute("data-quick-quote-surface");
  const endSurface = end.closest("[data-quick-quote-surface]")?.getAttribute("data-quick-quote-surface");
  if (!startSurface || startSurface !== endSurface) return null;
  return (QUICK_QUOTE_SURFACES as readonly string[]).includes(startSurface)
    ? (startSurface as QuickQuoteSurface)
    : null;
}

/** The selection text the toolbar acts on, or null when it is empty or too large. */
export function normalizeQuickQuoteText(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  if (text.length > QUICK_QUOTE_MAX_CHARS) return null;
  const trimmed = text.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/** The language name for a locale such as "en-US": "English". Used in the translation request. */
export function localeLanguageName(locale: string): string {
  const base = locale.split("-")[0] ?? "en";
  try {
    // The name is shown in the shipped interface language (English), whatever the text language is.
    return new Intl.DisplayNames(["en"], { type: "language" }).of(base) ?? base;
  } catch {
    return base;
  }
}

/** Quotes the text into the composer's Markdown as a block quote (the existing quote helper). */
export function buildQuickQuotePrompt(text: string, language: string): string {
  return `Translate the following text into ${language}. Reply with only the translation.\n\n${quoteBlock(
    text,
  )}`;
}

export function buildQuickAskPrompt(text: string): string {
  return `Explain the following text and answer any question it raises.\n\n${quoteBlock(text)}`;
}

function quoteBlock(text: string): string {
  return text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}
