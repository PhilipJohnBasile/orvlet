/**
 * Prompt presets (specs/prompt-presets.md): ten numbered slots of reusable prompts or slash
 * commands, stored as the `promptPresets` application setting. Pure.
 */
import { z } from "zod";

/** Shipped independently of the user's ten saved slots. */
export const TENFOLD_PROMPT = {
  command: "10x",
  title: "Find a 10× improvement",
  text: [
    "Hey my really cracked engineering friend had a look at what we're doing here and told me there was like a 10x improvement in the app and I just can't find it. Can you help?",
    "I don’t know where to look. Start with what people do most often. Where could we cut the time, work, or steps by a factor of ten? Trace the strongest lead through the code, measure the current behavior, and suggest the smallest experiment that could prove you wrong. Tell me what you measured, what’s still a guess, and what we’d trade away. If nothing supports 10×, give me the best opportunity you found.",
  ].join("\n\n"),
} as const;

export const PROMPT_PRESET_SLOT_COUNT = 10;
export const PROMPT_PRESET_MAX_CHARS = 8_000;

/** Ten entries, slot 1 first; `null` is an empty slot. */
export type PromptPresets = readonly (string | null)[];

/** The stored value as the settings file may hold it; read through `normalizePromptPresets`. */
export const promptPresetsSettingSchema = z
  .array(z.union([z.string().max(PROMPT_PRESET_MAX_CHARS), z.null()]))
  .max(PROMPT_PRESET_SLOT_COUNT);

function slotText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.slice(0, PROMPT_PRESET_MAX_CHARS);
  return text.trim() ? text : null;
}

export function normalizePromptPresets(value: unknown): (string | null)[] {
  const source = Array.isArray(value) ? value : [];
  return Array.from({ length: PROMPT_PRESET_SLOT_COUNT }, (_, index) => slotText(source[index]));
}

/** Slot numbers are 1…10; the key for slot 10 is `0`. */
export function promptPresetSlotKey(slot: number): string {
  return slot === PROMPT_PRESET_SLOT_COUNT ? "0" : String(slot);
}

export function promptPresetSlotForKey(key: string): number | null {
  if (!/^[0-9]$/u.test(key)) return null;
  return key === "0" ? PROMPT_PRESET_SLOT_COUNT : Number(key);
}

export function isPromptPresetSlot(slot: number): boolean {
  return Number.isInteger(slot) && slot >= 1 && slot <= PROMPT_PRESET_SLOT_COUNT;
}

/** A new ten-slot array with `slot` set to `text` (blank clears it). */
export function setPromptPresetSlot(presets: unknown, slot: number, text: string | null): (string | null)[] {
  if (!isPromptPresetSlot(slot)) throw new RangeError(`Preset slot must be 1 to ${PROMPT_PRESET_SLOT_COUNT}`);
  const next = normalizePromptPresets(presets);
  next[slot - 1] = slotText(text);
  return next;
}

/** The composer text after inserting a preset: replaces an empty draft, else follows it on a new line. */
export function composeWithPromptPreset(draftText: string, preset: string): string {
  if (!draftText.trim()) return preset;
  return `${draftText.replace(/\s+$/u, "")}\n${preset}`;
}

/** The first line of a slot, for the list. */
export function promptPresetPreview(text: string | null, maxChars = 80): string {
  if (!text) return "";
  const line = text.trim().split(/\r?\n/u, 1)[0] ?? "";
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

export type PresetsCommand = { kind: "open" } | { kind: "insert"; slot: number } | { kind: "usage" };

/** `/presets` opens the menu; `/presets <1-10>` inserts that slot; anything else is a usage error. */
export function parsePresetsCommand(text: string): PresetsCommand | null {
  const match = /^\/presets(?:\s+([\s\S]*))?$/iu.exec(text.trim());
  if (!match) return null;
  const argument = match[1]?.trim() ?? "";
  if (!argument) return { kind: "open" };
  if (/^\d{1,2}$/u.test(argument) && isPromptPresetSlot(Number(argument))) {
    return { kind: "insert", slot: Number(argument) };
  }
  return { kind: "usage" };
}
