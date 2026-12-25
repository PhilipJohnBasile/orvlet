// New Windows restored after relaunch (specs/desktop-windows.md, "Restore New Windows"): the window
// key that keys each window's side pane layout, and its placement. Nothing else is stored.
import { z } from "zod";

export const MAX_RESTORED_MAIN_WINDOWS = 16;
/** Page URL query key that carries a New Window's key to its renderer. */
export const MAIN_WINDOW_KEY_QUERY_KEY = "mainWindowKey";

export const mainWindowDescriptorSchema = z
  .object({
    windowKey: z.string().uuid(),
    bounds: z
      .object({
        x: z.number().int().min(-100_000).max(100_000),
        y: z.number().int().min(-100_000).max(100_000),
        width: z.number().int().min(320).max(20_000),
        height: z.number().int().min(320).max(20_000),
      })
      .strict(),
    maximized: z.boolean(),
  })
  .strict();
export type MainWindowDescriptor = z.infer<typeof mainWindowDescriptorSchema>;

export const mainWindowDescriptorsSchema = z.array(mainWindowDescriptorSchema).max(MAX_RESTORED_MAIN_WINDOWS);

/** Tolerant only on stored reads: malformed and duplicate entries are dropped. */
export function recoverMainWindowDescriptors(value: unknown): MainWindowDescriptor[] {
  if (!Array.isArray(value)) return [];
  const unique = new Map<string, MainWindowDescriptor>();
  for (const raw of value.slice(0, MAX_RESTORED_MAIN_WINDOWS * 4)) {
    const parsed = mainWindowDescriptorSchema.safeParse(raw);
    if (parsed.success && !unique.has(parsed.data.windowKey) && unique.size < MAX_RESTORED_MAIN_WINDOWS) {
      unique.set(parsed.data.windowKey, parsed.data);
    }
  }
  return [...unique.values()];
}

/** A window key read from a page URL, or undefined when absent or not a UUID. */
export function parseMainWindowKey(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && z.string().uuid().safeParse(trimmed).success ? trimmed : undefined;
}
