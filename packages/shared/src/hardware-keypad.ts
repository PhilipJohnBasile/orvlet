/**
 * Hardware keypad (specs/hardware-keypad-adapter.md): macro keypads and stream decks that send
 * ordinary key presses (typically F13–F24 or a modifier chord) trigger Orvlet actions through
 * system-wide shortcuts. Pure: the action list, the settings schema and the binding checks.
 */
import { z } from "zod";
import { validateQuickEntryShortcut } from "./desktopWindows.js";

export const KEYPAD_ACTIONS = [
  "show-orvlet",
  "new-task",
  "quick-entry",
  "next-attention-task",
  "approve-pending",
  "deny-pending",
  "toggle-sidebar",
  "toggle-terminal",
] as const;
export type KeypadAction = (typeof KEYPAD_ACTIONS)[number];

export const KEYPAD_ACTION_LABELS: Record<KeypadAction, string> = {
  "show-orvlet": "Show Orvlet",
  "new-task": "New task",
  "quick-entry": "Quick Entry",
  "next-attention-task": "Next task needing attention",
  "approve-pending": "Approve the shown request",
  "deny-pending": "Deny the shown request",
  "toggle-sidebar": "Toggle sidebar",
  "toggle-terminal": "Toggle terminal",
};

/**
 * Actions that answer an approval run only when an Orvlet main window is already in front, where
 * the request is visible; otherwise the key only brings Orvlet forward on the waiting task.
 */
export const KEYPAD_FOCUS_REQUIRED_ACTIONS: ReadonlySet<KeypadAction> = new Set(["approve-pending", "deny-pending"]);

export const MAX_KEYPAD_BINDINGS = KEYPAD_ACTIONS.length;

export const keypadBindingSchema = z.strictObject({
  action: z.enum(KEYPAD_ACTIONS),
  accelerator: z.string().trim().min(1).max(64),
});
export type KeypadBinding = z.infer<typeof keypadBindingSchema>;

export const keypadBindingsSchema = z.array(keypadBindingSchema).max(MAX_KEYPAD_BINDINGS);

export type KeypadBindingProblem = { action: KeypadAction; accelerator: string; reason: "invalid" | "duplicate" };

/** Valid, distinct bindings (one per action, one action per key) and the ones that were dropped. Pure. */
export function normalizeKeypadBindings(bindings: readonly KeypadBinding[]): {
  bindings: KeypadBinding[];
  problems: KeypadBindingProblem[];
} {
  const result: KeypadBinding[] = [];
  const problems: KeypadBindingProblem[] = [];
  const actions = new Set<KeypadAction>();
  const keys = new Set<string>();
  for (const binding of bindings) {
    const accelerator = binding.accelerator.trim();
    if (!validateQuickEntryShortcut(accelerator).ok) {
      problems.push({ action: binding.action, accelerator, reason: "invalid" });
      continue;
    }
    if (actions.has(binding.action) || keys.has(accelerator)) {
      problems.push({ action: binding.action, accelerator, reason: "duplicate" });
      continue;
    }
    actions.add(binding.action);
    keys.add(accelerator);
    result.push({ action: binding.action, accelerator });
  }
  return { bindings: result, problems };
}

export interface KeypadStatus {
  enabled: boolean;
  registered: Array<{ action: KeypadAction; accelerator: string }>;
  failed: Array<{ action: KeypadAction; accelerator: string; reason: "invalid" | "duplicate" | "in-use" }>;
}
