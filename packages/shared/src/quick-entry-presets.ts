/**
 * Quick Entry ask presets (specs/desktop-windows.md, section 3, "Ask presets"): a `/command` typed at
 * the start of a Quick Entry question fixes the model and the system prompt of the task the panel
 * starts. Pure: the panel parses its own field with `parseQuickEntryPreset`, Main validates the
 * preset it was told to use, and the renderer that starts the task applies it.
 */
import { z } from "zod";

/** A preset's command without its slash: lower-case letters, digits and dashes. */
export const QUICK_ENTRY_PRESET_COMMAND_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/u;
export const QUICK_ENTRY_MAX_PRESETS = 24;

/**
 * One preset. `profile` names a custom agent profile: its instructions are the task's system prompt
 * (specs/agent-profiles.md), so a preset fixes the prompt through the profile the user edits under
 * Settings → Agents. The model is fixed when `providerId` and `modelId` are both set.
 */
export const quickEntryPresetSchema = z
  .object({
    command: z.string().regex(QUICK_ENTRY_PRESET_COMMAND_PATTERN),
    /** A custom agent profile's name (`custom:<name>` once resolved). */
    profile: z.string().trim().min(1).max(64),
    label: z.string().trim().min(1).max(80).optional(),
    providerId: z.string().trim().min(1).max(200).optional(),
    modelId: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .refine((value) => (value.providerId === undefined) === (value.modelId === undefined), {
    message: "A preset fixes a model with both a provider and a model, or neither.",
  });
export type QuickEntryPreset = z.infer<typeof quickEntryPresetSchema>;

export const quickEntryPresetsSchema = z
  .array(quickEntryPresetSchema)
  .max(QUICK_ENTRY_MAX_PRESETS)
  .refine(
    (presets) => new Set(presets.map((preset) => preset.command)).size === presets.length,
    { message: "Two presets cannot share a command." },
  );

/** Where the preset a submitted question asked for is resolved to. */
export interface QuickEntryPresetChoice {
  readonly command: string;
  readonly profile: string;
  readonly providerId?: string;
  readonly modelId?: string;
}

/** A pasted image the panel sends with a question (vision models only). */
export const QUICK_ENTRY_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
/** Base64 characters of about 6 MB of image data. */
export const QUICK_ENTRY_IMAGE_MAX_BASE64_CHARS = 8_000_000;

export const quickEntryImageSchema = z
  .object({
    dataBase64: z.string().min(1).max(QUICK_ENTRY_IMAGE_MAX_BASE64_CHARS),
    mime: z.enum(QUICK_ENTRY_IMAGE_MIME_TYPES),
    fileName: z.string().trim().min(1).max(120),
  })
  .strict();
export type QuickEntryImage = z.infer<typeof quickEntryImageSchema>;

/**
 * `/command` at the start of a question: the matching preset and the question without the command.
 * Undefined when the text does not start with a known command (an unknown `/name` stays part of the
 * question). Pure.
 */
export function parseQuickEntryPreset(
  text: string,
  presets: readonly QuickEntryPreset[],
): { preset: QuickEntryPreset; text: string } | undefined {
  const match = /^\/([a-z0-9-]{1,32})(?:\s+|$)/u.exec(text);
  if (!match) return undefined;
  const preset = presets.find((candidate) => candidate.command === match[1]);
  if (!preset) return undefined;
  return { preset, text: text.slice(match[0].length).trim() };
}

/** The presets whose command starts with `query` (the text after `/`), in their stored order. Pure. */
export function quickEntryPresetSuggestions(
  query: string,
  presets: readonly QuickEntryPreset[],
): QuickEntryPreset[] {
  const prefix = query.replace(/^\//u, "").toLowerCase();
  return presets.filter((preset) => preset.command.startsWith(prefix));
}

/** What the panel shows for a preset: its label or `/command`, and the model when one is fixed. Pure. */
export function quickEntryPresetLabel(preset: Pick<QuickEntryPreset, "command" | "label" | "modelId">): string {
  const name = preset.label ?? `/${preset.command}`;
  return preset.modelId ? `${name} · ${preset.modelId.split("/").at(-1) ?? preset.modelId}` : name;
}
