/**
 * Computer Use contracts shared by the agent runtime, the Local Host, Electron Main and the
 * renderer. The behavior is specified in specs/computer-use.md.
 */
import { z } from "zod";
import { computerUseBackgroundIssue } from "./computerUseBackground.js";
export { computerUseBackgroundIssue } from "./computerUseBackground.js";
import { normalizeComputerUseApp } from "./computerUseReadOnly.js";
export * from "./computerUseAppTiers.js";
export {
  classifyComputerUseAppAccess,
  COMPUTER_USE_TOOL_NAMES,
  computerUseReadOnlyRefusal,
  isComputerUseAppAllowed,
  isComputerUseAppReadOnly,
  isComputerUseReadOnlyMethod,
  isComputerUseReadOnlyTool,
  isComputerUseToolName,
  normalizeComputerUseApp,
  type ComputerUseAppAccess,
  type ComputerUseToolName,
} from "./computerUseReadOnly.js";
import { COMPUTER_USE_BATCH_MAX_TIMEOUT_MS, estimateComputerUseBatchTimeoutMs } from "./computerUseBatchBudget.js";
export * from "./computerUseBatchBudget.js";
import { computerUseClickModifiersSchema, computerUseElementCommandSchemas } from "./computerUseElements.js";
export * from "./computerUseElements.js";

/** Version of the stdin/stdout protocol spoken by the native helper. */
export const COMPUTER_USE_HELPER_PROTOCOL_VERSION = 6;

/**
 * Permission rule key shared by all app-scoped Computer Use tools. A project rule
 * `{ toolName: "ComputerUse", ruleContent: "<app>" }` allows every Computer Use action on that app.
 */
export const COMPUTER_USE_PERMISSION_RULE_KEY = "ComputerUse";

// Tool names live in computerUseReadOnly.ts with the per-app lists and are re-exported above.

/**
 * Permission rule key of `computer_use_clipboard_write`. The clipboard is not app-scoped, so an
 * app rule never covers it; a rule under this key (no content) allows clipboard writes.
 */
export const COMPUTER_USE_CLIPBOARD_PERMISSION_RULE_KEY = "ComputerUseClipboard";

/** The global shortcut that stops Computer Use (Electron accelerator syntax). */
export const COMPUTER_USE_STOP_ACCELERATOR = "Control+Alt+Command+.";
export const COMPUTER_USE_STOP_SHORTCUT_LABEL = "⌃⌥⌘.";

// ── Commands ──

const appSchema = z.string().trim().min(1).max(256);
const coordinateSchema = z.number().finite().min(-100_000).max(100_000);
const elementIndexSchema = z.number().int().min(0).max(100_000);
const menuPathPartSchema = z.string().trim().min(1).max(200);
const sizeSchema = z.number().finite().positive().max(100_000);

export const COMPUTER_USE_MAX_BATCH_ACTIONS = 20;
export const COMPUTER_USE_MAX_CLIPBOARD_CHARS = 100_000;

const clickFields = {
  elementIndex: elementIndexSchema.optional(),
  x: coordinateSchema.optional(),
  y: coordinateSchema.optional(),
  button: z.enum(["left", "right", "middle"]).optional(),
  clickCount: z.number().int().min(1).max(3).optional(),
  modifiers: computerUseClickModifiersSchema.optional(),
};
const scrollFields = {
  direction: z.enum(["up", "down", "left", "right"]),
  amount: z.number().int().min(1).max(50).optional(),
  elementIndex: elementIndexSchema.optional(),
  x: coordinateSchema.optional(),
  y: coordinateSchema.optional(),
  modifiers: computerUseClickModifiersSchema.optional(),
};
const dragFields = { fromX: coordinateSchema, fromY: coordinateSchema, toX: coordinateSchema, toY: coordinateSchema };
const typeTextFields = { text: z.string().min(1).max(10_000) };
const pressKeyFields = { key: z.string().trim().min(1).max(64), repeatCount: z.number().int().min(1).max(50).optional() };
const selectMenuFields = { path: z.array(menuPathPartSchema).min(2).max(8) };

/** One action of a batch: a single-app action without its own `app`. */
export const computerUseBatchActionSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("click"), ...clickFields }).strict(),
  z.object({ method: z.literal("typeText"), ...typeTextFields }).strict(),
  z.object({ method: z.literal("pressKey"), ...pressKeyFields }).strict(),
  z.object({ method: z.literal("scroll"), ...scrollFields }).strict(),
  z.object({ method: z.literal("drag"), ...dragFields }).strict(),
  z.object({ method: z.literal("selectMenuItem"), ...selectMenuFields }).strict(),
  z.object({ method: z.literal("wait"), seconds: z.number().min(0).max(10) }).strict(),
]);
export type ComputerUseBatchAction = z.infer<typeof computerUseBatchActionSchema>;

const computerUseCommandBaseSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("listApps") }).strict(),
  z.object({ method: z.literal("openApp"), app: appSchema }).strict(),
  z
    .object({
      method: z.literal("getAppState"),
      app: appSchema,
      screenshot: z.boolean().optional(),
      maxElements: z.number().int().min(20).max(1_500).optional(),
    })
    .strict(),
  z.object({ method: z.literal("screenshot"), app: appSchema }).strict(),
  z.object({ method: z.literal("click"), app: appSchema, ...clickFields,
    background: z.boolean().optional() }).strict(),
  z.object({ method: z.literal("typeText"), app: appSchema, text: z.string().min(1).max(10_000),
    background: z.boolean().optional(), elementIndex: elementIndexSchema.optional() }).strict(),
  z.object({ method: z.literal("pressKey"), app: appSchema, ...pressKeyFields,
    background: z.boolean().optional() }).strict(),
  z.object({ method: z.literal("scroll"), app: appSchema, ...scrollFields }).strict(),
  z
    .object({
      method: z.literal("drag"),
      app: appSchema,
      fromX: coordinateSchema,
      fromY: coordinateSchema,
      toX: coordinateSchema,
      toY: coordinateSchema,
    })
    .strict(),
  z.object({ method: z.literal("listDisplays") }).strict(),
  z.object({ method: z.literal("moveWindowToDisplay"), app: appSchema, displayId: z.number().int().min(0).max(2 ** 32) }).strict(),
  z.object({ method: z.literal("setFullScreen"), app: appSchema, fullScreen: z.boolean() }).strict(),
  // Teach mode: outline a region of the app with a note; never input (specs/computer-use.md).
  z
    .object({
      method: z.literal("highlight"),
      app: appSchema,
      elementIndex: elementIndexSchema.optional(),
      x: coordinateSchema.optional(),
      y: coordinateSchema.optional(),
      width: sizeSchema.optional(),
      height: sizeSchema.optional(),
      text: z.string().max(280),
      seconds: z.number().min(2).max(60).optional(),
      clear: z.boolean().optional(),
    })
    .strict(),
  z
    .object({ method: z.literal("listMenuItems"), app: appSchema, path: z.array(menuPathPartSchema).max(8).optional() })
    .strict(),
  z.object({ method: z.literal("selectMenuItem"), app: appSchema, ...selectMenuFields }).strict(),
  z
    .object({
      method: z.literal("zoom"),
      app: appSchema,
      x: coordinateSchema,
      y: coordinateSchema,
      width: sizeSchema,
      height: sizeSchema,
    })
    .strict(),
  z
    .object({
      method: z.literal("batch"),
      app: appSchema,
      actions: z.array(computerUseBatchActionSchema).min(1).max(COMPUTER_USE_MAX_BATCH_ACTIONS),
    })
    .strict(),
  z.object({ method: z.literal("readClipboard"), maxChars: z.number().int().min(1).max(COMPUTER_USE_MAX_CLIPBOARD_CHARS).optional() }).strict(),
  z.object({ method: z.literal("writeClipboard"), text: z.string().max(COMPUTER_USE_MAX_CLIPBOARD_CHARS) }).strict(),
  /** Cancels an in-flight request of the same session (the agent aborted the tool call). */
  z.object({ method: z.literal("cancelRequest"), requestId: z.string().min(1).max(200) }).strict(),
  ...computerUseElementCommandSchemas,
]);

export const computerUseCommandSchema = computerUseCommandBaseSchema.superRefine((command, context) => {
  const backgroundIssue = computerUseBackgroundIssue(command);
  if (backgroundIssue) context.addIssue({ code: "custom", path: [backgroundIssue.path], message: backgroundIssue.message });
  if (
    command.method === "batch" &&
    estimateComputerUseBatchTimeoutMs(command.actions) > COMPUTER_USE_BATCH_MAX_TIMEOUT_MS
  ) {
    context.addIssue({
      code: "custom",
      path: ["actions"],
      message: "The estimated batch exceeds the " + (COMPUTER_USE_BATCH_MAX_TIMEOUT_MS / 1_000) + "-second limit. Shorten the sequence before asking for approval.",
    });
  }
});

export type ComputerUseCommand = z.infer<typeof computerUseCommandSchema>;
export type ComputerUseCommandMethod = ComputerUseCommand["method"];

export const computerUseErrorSchema = z
  .object({ code: z.string().min(1).max(100), message: z.string().max(4_000) })
  .strict();
export type ComputerUseError = z.infer<typeof computerUseErrorSchema>;

/** What the host answers to one command. `result` is the helper's JSON result, passed through. */
export const computerUseExecuteResultSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      result: z.unknown(),
      /** Current global allowed-apps list, so a live session sees settings changes. */
      allowedApps: z.array(z.string()).max(500).optional(),
      /** Current global read-only-apps list (row 900), refreshed like `allowedApps`. */
      readOnlyApps: z.array(z.string()).max(500).optional(),
      /** Current global denied-apps list (row 1784), refreshed like `allowedApps`. */
      deniedApps: z.array(z.string()).max(500).optional(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: computerUseErrorSchema,
      allowedApps: z.array(z.string()).max(500).optional(),
      readOnlyApps: z.array(z.string()).max(500).optional(),
      deniedApps: z.array(z.string()).max(500).optional(),
    })
    .strict(),
]);
export type ComputerUseExecuteResult = z.infer<typeof computerUseExecuteResultSchema>;

// ── Status for the renderer ──

export const computerUseUnsupportedReasonSchema = z.enum([
  "platform",
  "os-version",
  "helper-missing",
]);

export const computerUseStatusSchema = z
  .object({
    supported: z.boolean(),
    unsupportedReason: computerUseUnsupportedReasonSchema.optional(),
    /** Null when the helper could not be asked (unsupported, missing or failing). */
    accessibility: z.boolean().nullable(),
    screenRecording: z.boolean().nullable(),
    /** The app that currently receives Computer Use actions, if any. */
    activeApp: z.string().nullable(),
    stopShortcut: z.string(),
    /** Exact running app bundle that owns the macOS permissions, including packaged builds. */
    permissionOwnerPath: z.string().optional(),
    error: z.string().optional(),
  })
  .strict();
export type ComputerUseStatus = z.infer<typeof computerUseStatusSchema>;

export const computerUsePermissionKindSchema = z.enum(["accessibility", "screenRecording"]);
export type ComputerUsePermissionKind = z.infer<typeof computerUsePermissionKindSchema>;

// ── Apps and keys ──

// App-name normalization and the allowed/read-only list matches live in computerUseReadOnly.ts
// and are re-exported above.

export { isComputerUseTerminalApp } from "./computerUseTerminalApps.js";

const MODIFIER_ALIASES: Record<string, "cmd" | "shift" | "option" | "ctrl" | "fn"> = {
  cmd: "cmd",
  command: "cmd",
  meta: "cmd",
  super: "cmd",
  "⌘": "cmd",
  shift: "shift",
  "⇧": "shift",
  alt: "option",
  option: "option",
  opt: "option",
  "⌥": "option",
  ctrl: "ctrl",
  control: "ctrl",
  "⌃": "ctrl",
  fn: "fn",
  function: "fn",
};

const KEY_ALIASES: Record<string, string> = {
  backspace: "delete",
  esc: "escape",
  enter: "return",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
};

export interface ComputerUseKeyCombo {
  modifiers: ReadonlyArray<"cmd" | "shift" | "option" | "ctrl" | "fn">;
  key: string;
  /** Canonical text, e.g. `cmd+shift+t`. */
  normalized: string;
}

/** Parses a key combo the same way the helper does. Returns null for unparseable input. */
export function parseComputerUseKeyCombo(input: string): ComputerUseKeyCombo | null {
  let rest = input.trim();
  if (!rest) return null;
  const modifiers = new Set<"cmd" | "shift" | "option" | "ctrl" | "fn">();
  while (rest.length > 1 && "⌘⇧⌥⌃".includes(rest[0]!)) {
    modifiers.add(MODIFIER_ALIASES[rest[0]!]!);
    rest = rest.slice(1);
    if (rest.startsWith("+")) rest = rest.slice(1);
  }
  let parts = rest.split("+");
  if (rest.endsWith("++")) parts = [...parts.slice(0, -2), "+"];
  const keyPart = parts.at(-1)?.trim();
  if (!keyPart) return null;
  for (const part of parts.slice(0, -1)) {
    const modifier = MODIFIER_ALIASES[part.trim().toLowerCase()];
    if (!modifier) return null;
    modifiers.add(modifier);
  }
  const lowered = keyPart.toLowerCase();
  const key = KEY_ALIASES[lowered] ?? lowered;
  const order = ["ctrl", "option", "shift", "cmd", "fn"] as const;
  const sorted = order.filter((modifier) => modifiers.has(modifier));
  return { modifiers: sorted, key, normalized: [...sorted, key].join("+") };
}

const HIGH_RISK_COMBOS = new Set([
  "cmd+q",
  "shift+cmd+q",
  "option+shift+cmd+q",
  "ctrl+cmd+q",
  "cmd+w",
  "option+cmd+w",
  "cmd+delete",
  "shift+cmd+delete",
  "option+shift+cmd+delete",
  "option+cmd+delete",
  "option+cmd+escape",
  "cmd+forwarddelete",
]);

export type ComputerUseKeyRisk = "normal" | "high" | "stop-shortcut";

/**
 * Classifies a key combo: `high` combos quit apps, close windows, delete, force quit or lock the
 * session and need confirmation every time; the stop shortcut is never sent by the agent.
 */
export function classifyComputerUseKey(input: string): ComputerUseKeyRisk {
  const combo = parseComputerUseKeyCombo(input);
  if (!combo) return "normal";
  const has = (modifier: ComputerUseKeyCombo["modifiers"][number]) => combo.modifiers.includes(modifier);
  if (combo.key === "." && has("ctrl") && has("option") && has("cmd")) return "stop-shortcut";
  if (HIGH_RISK_COMBOS.has(combo.normalized)) return "high";
  if (has("ctrl") && has("option") && has("cmd")) return "high";
  return "normal";
}

// ── Live preview (specs/computer-use.md, "Live preview") ──

export const COMPUTER_USE_PREVIEW_IMAGE_TYPES = ["image/jpeg", "image/png"] as const;

/** Main → renderer: one picture of the window the agent is acting on. Kept in memory only. */
export const computerUsePreviewFrameSchema = z
  .object({
    app: z.string().max(256),
    sessionId: z.string().min(1).max(256).optional(),
    workspaceKey: z.string().min(1).max(4096).optional(),
    windowTitle: z.string().max(512).optional(),
    mimeType: z.enum(COMPUTER_USE_PREVIEW_IMAGE_TYPES),
    /** Base64 image data (the helper's JPEG). */
    data: z.string().min(1).max(24 * 1024 * 1024),
    width: z.number().int().positive().max(20_000),
    height: z.number().int().positive().max(20_000),
    capturedAt: z.number().int().nonnegative(),
    /** `agent`: a screenshot the agent's own request returned; `preview`: a refresh frame. */
    source: z.enum(["agent", "preview"]),
  })
  .strict();
export type ComputerUsePreviewFrame = z.infer<typeof computerUsePreviewFrameSchema>;

export const computerUsePreviewStateSchema = z
  .object({
    status: z.enum(["idle", "live", "permission-missing", "unavailable"]),
    /** The task/workspace scope; absent only in older preview events. */
    sessionId: z.string().min(1).max(256).nullable().optional(),
    workspaceKey: z.string().min(1).max(4096).nullable().optional(),
    /** The app being acted on, or null when Computer Use is idle. */
    app: z.string().max(256).nullable(),
  })
  .strict();
export type ComputerUsePreviewState = z.infer<typeof computerUsePreviewStateSchema>;

type ComputerUseScreenshotImage = {
  mimeType: ComputerUsePreviewFrame["mimeType"];
  data: string;
  width: number;
  height: number;
  windowTitle?: string;
};

/** A screenshot payload in a helper result (`screenshot` or `getAppState`), or null. Pure. */
export function extractComputerUseScreenshot(result: unknown): ComputerUseScreenshotImage | null {
  if (!result || typeof result !== "object") return null;
  const record = result as { screenshot?: unknown; windowTitle?: unknown };
  const shot = record.screenshot as { mimeType?: unknown; data?: unknown; width?: unknown; height?: unknown } | undefined;
  if (!shot || typeof shot !== "object") return null;
  const mimeType = (COMPUTER_USE_PREVIEW_IMAGE_TYPES as readonly unknown[]).includes(shot.mimeType)
    ? (shot.mimeType as ComputerUsePreviewFrame["mimeType"])
    : null;
  if (!mimeType || typeof shot.data !== "string" || !shot.data) return null;
  const { width, height } = shot;
  if (typeof width !== "number" || typeof height !== "number") return null;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null;
  return {
    mimeType,
    data: shot.data,
    width,
    height,
    ...(typeof record.windowTitle === "string" && record.windowTitle
      ? { windowTitle: record.windowTitle.slice(0, 512) }
      : {}),
  };
}
