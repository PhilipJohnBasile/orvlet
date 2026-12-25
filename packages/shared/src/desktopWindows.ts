// Desktop window features (specs/desktop-windows.md): Split View menu state, task windows, Quick
// Entry and Handoff. Channel names, runtime-validated payloads and pure helpers shared by Main,
// the preload bridge and the renderer.
import { z } from "zod";
import { remoteTaskDetailSchema } from "./remoteControl.js";
import {
  QUICK_ENTRY_PRESET_COMMAND_PATTERN,
  quickEntryImageSchema,
  quickEntryPresetSchema,
  type QuickEntryImage,
  type QuickEntryPreset,
} from "./quick-entry-presets.js";

export const DesktopWindowChannels = {
  /** Renderer → Main: enabled state of View ▸ Split View for the sender's window. */
  SyncSplitViewMenuState: "orvlet:sync-split-view-menu-state",
  /** Renderer → Main: open (or focus) a task window attached to the owner window's Local Host. */
  OpenTaskWindow: "orvlet:open-task-window",
  /** Main → Renderer: open the requested task view in an existing task window. */
  OpenTaskWindowView: "orvlet:open-task-window-view",
  /** Task renderer → Main: its view-request listener is installed; excludes folder readiness. */
  TaskWindowViewReady: "orvlet:task-window-view-ready",
  /** Renderer → Main: the matching task renderer accepted its pending view request. */
  TaskWindowViewApplied: "orvlet:task-window-view-applied",
  /** Renderer → Main: Quick Entry registration status for Settings. */
  GetQuickEntryStatus: "orvlet:get-quick-entry-status",
  /** Renderer (main window) → Main: the project a Quick Entry task would start in. */
  SyncQuickEntryTarget: "orvlet:sync-quick-entry-target",
  /** Quick Entry panel → Main: the target project label shown in the panel. */
  GetQuickEntryTarget: "orvlet:get-quick-entry-target",
  /** Quick Entry panel → Main: start a task with this text. */
  SubmitQuickEntry: "orvlet:submit-quick-entry",
  /** Quick Entry panel → Main: close the panel (Escape). */
  CloseQuickEntry: "orvlet:close-quick-entry",
  /** Main → Renderer (main window): Quick Entry text is waiting; take it with TakeQuickEntries. */
  QuickEntryAvailable: "orvlet:quick-entry-available",
  /** Renderer (main window) → Main: take the queued Quick Entry texts addressed to this window. */
  TakeQuickEntries: "orvlet:take-quick-entries",
  /** Renderer (main window) → Main: the panel conversation's task id and bounded projection. */
  QuickEntryConversationReport: "orvlet:quick-entry-conversation-report",
  /** Main → Quick Entry panel: the panel conversation (null when there is none). */
  QuickEntryConversation: "orvlet:quick-entry-conversation",
  /** Quick Entry panel → Main: the current panel conversation. */
  GetQuickEntryConversation: "orvlet:get-quick-entry-conversation",
  /** Quick Entry panel → Main: Open in Orvlet or New chat for the panel conversation. */
  QuickEntryConversationAction: "orvlet:quick-entry-conversation-action",
  /** Quick Entry panel → Main: the `/command` ask presets Main was told (row 2451). */
  GetQuickEntryPresets: "orvlet:get-quick-entry-presets",
  /** Quick Entry panel → Main: waiting-approval count/title (0 while locked) and resident local model. */
  GetQuickEntryContext: "orvlet:get-quick-entry-context",
  /** Quick Entry panel → Main: hide panel and focus/open the first waiting task safely in Orvlet. */
  OpenQuickEntryWaiting: "orvlet:open-quick-entry-waiting",
} as const;

/** Query key and values that select what a renderer page shows (absent = a main window). */
export const DESKTOP_WINDOW_ROLE_QUERY_KEY = "windowRole";
export type DesktopWindowRole = "main" | "task" | "quickEntry";

export function parseDesktopWindowRole(value: string | null | undefined): DesktopWindowRole {
  return value === "task" || value === "quickEntry" ? value : "main";
}

// ============================================================================
// Split View menu state
// ============================================================================

export const splitViewMenuStateSchema = z
  .object({
    canSplit: z.boolean(),
    canFocusOther: z.boolean(),
    canClose: z.boolean(),
    canMoveLeft: z.boolean(),
    canMoveRight: z.boolean(),
    canMoveUp: z.boolean(),
    canMoveDown: z.boolean(),
    canToggleMaximized: z.boolean(),
  })
  .strict();

export type SplitViewMenuState = z.infer<typeof splitViewMenuStateSchema>;

export const EMPTY_SPLIT_VIEW_MENU_STATE: SplitViewMenuState = {
  canSplit: false,
  canFocusOther: false,
  canClose: false,
  canMoveLeft: false,
  canMoveRight: false,
  canMoveUp: false,
  canMoveDown: false,
  canToggleMaximized: false,
};

export function isSameSplitViewMenuState(a: SplitViewMenuState, b: SplitViewMenuState): boolean {
  return (Object.keys(EMPTY_SPLIT_VIEW_MENU_STATE) as (keyof SplitViewMenuState)[]).every(
    (key) => a[key] === b[key],
  );
}

// ============================================================================
// Task windows
// ============================================================================

export const openTaskWindowRequestSchema = z
  .object({
    taskId: z.string().trim().min(1).max(256),
    workspacePath: z
      .string()
      .min(1)
      .max(4096)
      .refine((value) => !value.includes("\0")),
    title: z.string().max(200).optional(),
    /** Opens the task's design canvas in the window (specs/design-canvas.md). */
    view: z.literal("design").optional(),
  })
  .strict();

export type OpenTaskWindowRequest = z.infer<typeof openTaskWindowRequestSchema>;

/** Main's untrusted IPC input keeps remote identity markers visible so admission can reject them. */
export const untrustedOpenTaskWindowRequestSchema = openTaskWindowRequestSchema
  .extend({
    workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
    remoteSessionId: z.string().trim().min(1).max(256).optional(),
  })
  .strict();
export type UntrustedOpenTaskWindowRequest = z.infer<typeof untrustedOpenTaskWindowRequestSchema>;

/** Main → task renderer: select a view for the task this window already owns. */
export const taskWindowViewRequestSchema = z
  .object({
    taskId: z.string().trim().min(1).max(256),
    workspacePath: z
      .string()
      .min(1)
      .max(4096)
      .refine((value) => !value.includes("\0")),
    workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
    remoteSessionId: z.string().trim().min(1).max(256).optional(),
    view: z.literal("design"),
  })
  .strict();
export type TaskWindowViewRequest = z.infer<typeof taskWindowViewRequestSchema>;

// ============================================================================
// Quick Entry
// ============================================================================

export const DEFAULT_QUICK_ENTRY_SHORTCUT = "Alt+Space";
export const QUICK_ENTRY_TEXT_MAX_CHARS = 20_000;

export const quickEntryTargetSchema = z
  .object({
    workspacePath: z.string().trim().min(1).max(4096),
    workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
    label: z.string().trim().min(1).max(200),
  })
  .strict();

export type QuickEntryTarget = z.infer<typeof quickEntryTargetSchema>;

/** Bounded read-only status context Main shares with the Quick Entry panel header. */
export const quickEntryStatusContextSchema = z
  .object({
    /** Tasks waiting for approval/input across open main windows (0 while app-locked). */
    waitingCount: z.number().int().min(0).max(999),
    /** Title of the first waiting task for tooltip clarity (absent when none or locked). */
    firstWaitingTitle: z.string().max(80).optional(),
    /** Currently resident local Orvlet Engine chat model, read-only from Main's cached state. */
    loadedLocalModel: z
      .object({
        name: z.string().min(1).max(120),
        weightsBytes: z.number().nonnegative().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type QuickEntryStatusContext = z.infer<typeof quickEntryStatusContextSchema>;

// Ask presets and pasted images (row 2451) live in their own module; re-exported here so a window
// that already imports the Quick Entry contract gets them too.
export {
  QUICK_ENTRY_IMAGE_MAX_BASE64_CHARS,
  QUICK_ENTRY_IMAGE_MIME_TYPES,
  QUICK_ENTRY_MAX_PRESETS,
  QUICK_ENTRY_PRESET_COMMAND_PATTERN,
  parseQuickEntryPreset,
  quickEntryImageSchema,
  quickEntryPresetLabel,
  quickEntryPresetSchema,
  quickEntryPresetSuggestions,
  quickEntryPresetsSchema,
} from "./quick-entry-presets.js";
export type { QuickEntryImage, QuickEntryPreset } from "./quick-entry-presets.js";

export const quickEntrySubmitSchema = z
  .object({
    text: z.string().max(QUICK_ENTRY_TEXT_MAX_CHARS),
    /** `ask`: converse in the panel; `open` (default): start the task in a main window. */
    mode: z.enum(["open", "ask"]).optional(),
    /** `/command` preset the question asked for (row 2451), already parsed by the panel. */
    preset: z.string().regex(QUICK_ENTRY_PRESET_COMMAND_PATTERN).optional(),
    /** A pasted image for vision models (row 2451). */
    image: quickEntryImageSchema.optional(),
  })
  .strict()
  .refine((value) => value.text.trim().length > 0 || value.image !== undefined, {
    message: "A Quick Entry question has text or an image.",
  });

export interface PendingQuickEntry {
  id: string;
  text: string;
  target: QuickEntryTarget | null;
  /**
   * `open` (absent in older builds): New Task with the text as the draft. `ask`: start the panel
   * conversation's task. `send`: a follow-up to it. `end`: stop watching it (New chat).
   */
  kind?: "open" | "ask" | "send" | "end";
  conversationId?: string;
  taskId?: string;
  /** The `/command` preset an `ask` starts with (row 2451): model and system prompt. */
  preset?: QuickEntryPreset;
  /** A pasted image an `ask` attaches to the task's first turn (row 2451). */
  image?: z.infer<typeof quickEntryImageSchema>;
}

/** Renderer (main window) → Main: the panel conversation's task and its bounded projection. */
export const quickEntryConversationReportSchema = z
  .object({
    conversationId: z.string().uuid(),
    taskId: z.string().min(1).max(200).optional(),
    detail: remoteTaskDetailSchema.optional(),
    /** Why the task could not start, or why a follow-up was not sent (plain English). */
    error: z.string().min(1).max(500).optional(),
    notice: z.string().min(1).max(500).optional(),
    /** A follow-up was accepted by the task. */
    sent: z.literal(true).optional(),
  })
  .strict();
export type QuickEntryConversationReport = z.infer<typeof quickEntryConversationReportSchema>;

/** Main → Quick Entry panel: what the panel shows of its conversation. */
export interface QuickEntryConversationView {
  conversationId: string;
  question: string;
  taskId?: string;
  detail?: z.infer<typeof remoteTaskDetailSchema>;
  error?: string;
  notice?: string;
  /** A follow-up is on its way to the task. */
  sending?: boolean;
}

export const quickEntryConversationActionSchema = z.enum(["open", "new"]);
export type QuickEntryConversationAction = z.infer<typeof quickEntryConversationActionSchema>;

export interface QuickEntryStatus {
  /** Quick Entry exists on this platform build (desktop). */
  supported: boolean;
  enabled: boolean;
  shortcut: string;
  /** The global shortcut is registered right now. */
  registered: boolean;
  /** Why an enabled shortcut is not registered. */
  error: "in-use" | "invalid" | null;
}

const QUICK_ENTRY_MODIFIERS = ["CmdOrCtrl", "Ctrl", "Alt", "Shift"] as const;
type QuickEntryModifier = (typeof QUICK_ENTRY_MODIFIERS)[number];
const QUICK_ENTRY_PUNCTUATION = new Set([",", ".", "/", ";", "'", "[", "]", "\\", "`", "-", "="]);

function isQuickEntryKey(key: string): boolean {
  return (
    /^[A-Z0-9]$/.test(key) ||
    key === "Space" ||
    /^F([1-9]|1[0-9]|2[0-4])$/.test(key) ||
    QUICK_ENTRY_PUNCTUATION.has(key)
  );
}

interface ParsedQuickEntryAccelerator {
  modifiers: ReadonlySet<QuickEntryModifier>;
  key: string;
}

function parseQuickEntryAccelerator(accelerator: string): ParsedQuickEntryAccelerator | null {
  if (typeof accelerator !== "string" || accelerator.length === 0 || accelerator.length > 64) {
    return null;
  }
  // "+" cannot be a key here, so splitting on it is unambiguous.
  const tokens = accelerator.split("+");
  const key = tokens.pop();
  if (!key || !isQuickEntryKey(key)) return null;
  const modifiers = new Set<QuickEntryModifier>();
  for (const token of tokens) {
    if (!(QUICK_ENTRY_MODIFIERS as readonly string[]).includes(token)) return null;
    if (modifiers.has(token as QuickEntryModifier)) return null;
    modifiers.add(token as QuickEntryModifier);
  }
  return { modifiers, key };
}

function serializeQuickEntryAccelerator(parsed: ParsedQuickEntryAccelerator): string {
  return [...QUICK_ENTRY_MODIFIERS.filter((name) => parsed.modifiers.has(name)), parsed.key].join(
    "+",
  );
}

const MACOS_SYSTEM_QUICK_ENTRY_SHORTCUTS = new Set([
  "CmdOrCtrl+Space",
  "Ctrl+Space",
  "CmdOrCtrl+Alt+Space",
  "Ctrl+Alt+Space",
  "CmdOrCtrl+Q",
  "CmdOrCtrl+W",
  "CmdOrCtrl+H",
  "CmdOrCtrl+M",
  "CmdOrCtrl+Alt+H",
  "CmdOrCtrl+Alt+M",
  "CmdOrCtrl+Shift+3",
  "CmdOrCtrl+Shift+4",
  "CmdOrCtrl+Shift+5",
  "CmdOrCtrl+Ctrl+Q",
  "CmdOrCtrl+Ctrl+F",
  "CmdOrCtrl+Ctrl+Space",
  "CmdOrCtrl+`",
  "CmdOrCtrl+Shift+`",
]);

export type QuickEntryShortcutValidation =
  | { ok: true; accelerator: string }
  | { ok: false; reason: "format" | "modifier" | "system" };

/**
 * Validates a Quick Entry accelerator (Electron format, canonical modifier order). A shortcut needs
 * Command/Ctrl or Option/Alt, except a bare F-key; macOS system combinations are rejected.
 */
export function validateQuickEntryShortcut(accelerator: string): QuickEntryShortcutValidation {
  const parsed = parseQuickEntryAccelerator(accelerator);
  if (!parsed || serializeQuickEntryAccelerator(parsed) !== accelerator) {
    return { ok: false, reason: "format" };
  }
  const hasPrimaryModifier =
    parsed.modifiers.has("CmdOrCtrl") ||
    parsed.modifiers.has("Ctrl") ||
    parsed.modifiers.has("Alt");
  if (!hasPrimaryModifier && !/^F\d+$/.test(parsed.key)) {
    return { ok: false, reason: "modifier" };
  }
  if (MACOS_SYSTEM_QUICK_ENTRY_SHORTCUTS.has(accelerator)) {
    return { ok: false, reason: "system" };
  }
  return { ok: true, accelerator };
}

/** The default Quick Entry shortcut: ⌥Space. */
export function defaultQuickEntryShortcut(): string {
  return DEFAULT_QUICK_ENTRY_SHORTCUT;
}

export interface QuickEntryKeyEvent {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

const QUICK_ENTRY_CODE_KEYS: Readonly<Record<string, string>> = {
  Space: "Space",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
};

/**
 * Recording: a keydown → accelerator, "pending" for a modifier-only press, or null for a key Quick
 * Entry cannot use. The physical key (`code`) wins, so ⌥-modified characters record as their key.
 */
export function quickEntryAcceleratorFromEvent(
  event: QuickEntryKeyEvent,
): string | "pending" | null {
  if (["Shift", "Control", "Meta", "Alt", "AltGraph", "OS"].includes(event.key)) {
    return "pending";
  }
  let key: string | undefined;
  const code = event.code ?? "";
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit[0-9]$/.test(code)) key = code.slice(5);
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) key = code;
  else key = QUICK_ENTRY_CODE_KEYS[code];
  if (!key) return null;
  const modifiers = new Set<QuickEntryModifier>();
  if (event.metaKey) modifiers.add("CmdOrCtrl");
  if (event.ctrlKey) modifiers.add("Ctrl");
  if (event.altKey) modifiers.add("Alt");
  if (event.shiftKey) modifiers.add("Shift");
  return serializeQuickEntryAccelerator({ modifiers, key });
}

/** Display form: ⌃⌥⇧⌘ symbols. */
export function formatQuickEntryShortcut(accelerator: string): string {
  const parsed = parseQuickEntryAccelerator(accelerator);
  if (!parsed) return accelerator;
  const symbols = [
    parsed.modifiers.has("Ctrl") ? "⌃" : "",
    parsed.modifiers.has("Alt") ? "⌥" : "",
    parsed.modifiers.has("Shift") ? "⇧" : "",
    parsed.modifiers.has("CmdOrCtrl") ? "⌘" : "",
  ].join("");
  return `${symbols}${parsed.key}`;
}

/**
 * The same keys in the in-app shortcut format (`CmdOrCtrl+Shift+o`), for the conflict check against
 * Orvlet's own shortcuts; null when the key has no in-app form (Space).
 */
export function quickEntryShortcutToAppBinding(accelerator: string): string | null {
  const parsed = parseQuickEntryAccelerator(accelerator);
  if (!parsed || parsed.key === "Space") return null;
  const key = /^[A-Z]$/.test(parsed.key) ? parsed.key.toLowerCase() : parsed.key;
  return [...QUICK_ENTRY_MODIFIERS.filter((name) => parsed.modifiers.has(name)), key].join("+");
}

// ============================================================================
// Handoff
// ============================================================================

/** NSUserActivity type of an open task (declared in the packaged Info.plist). */
export const TASK_USER_ACTIVITY_TYPE = "app.orvlet.task";

export const taskUserActivityInfoSchema = z.object({
  taskId: z.string().trim().min(1).max(256),
});
