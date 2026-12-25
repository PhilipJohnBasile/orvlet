// Chat-scoped physical phone control (Android ADB and iPhone Mirroring/WebDriverAgent) with
// durable local-only conversation lock (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1706).
import { z } from "zod";
import type { PhoneControlElement, PhonePlatform, PhoneScreenObservation } from "./phone-control-types.js";

export const PHONE_GRANT_DURATION_MS = 15 * 60 * 1000; // 15 minutes
export const PHONE_GRANT_MAX_ACTIONS = 40;
export const PHONE_GRANT_MAX_UNCHANGED_STEPS = 3;
export const PHONE_OBSERVATION_MAX_AGE_MS = 30 * 1000; // 30 seconds

export type PhoneControlAction =
  | { kind: "tap"; targetId: string }
  | { kind: "type"; targetId: string; text: string }
  | { kind: "swipe"; fromX: number; fromY: number; toX: number; toY: number }
  | { kind: "navigate"; button: "home" | "back" };

export interface PhoneChatGrant {
  conversationId: string;
  sessionId: string;
  platform: PhonePlatform;
  deviceSerialOrEndpoint: string;
  grantedAt: number;
  expiresAt: number;
  dispatchedActions: number;
  unchangedCount: number;
  pausedForUnchanged: boolean;
}

export interface PhoneConversationPolicyState {
  conversationId: string;
  /** Durable marker: once a conversation is granted phone access, it stays local-only forever. */
  phoneLocalOnly: boolean;
  activeGrant?: PhoneChatGrant;
}

const PRIVATE_IPV4_RE =
  /^(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|127\.0\.0\.1)$/u;

export function isAllowedPhoneNumericAddress(host: string): boolean {
  const parts = host.trim().split(".");
  if (!PRIVATE_IPV4_RE.test(host.trim()) || parts.length !== 4) return false;
  return parts.every((p) => {
    const n = Number(p);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

/** Validates an iPhone WebDriverAgent endpoint (loopback USB forward or private numeric IPv4 only). */
export function validateWebDriverAgentEndpoint(rawUrl: string): {
  ok: true;
  origin: string;
  host: string;
  port: number;
} | {
  ok: false;
  error: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: "Invalid WebDriverAgent URL." };
  }
  if (parsed.protocol !== "http:") {
    return { ok: false, error: "WebDriverAgent endpoint must use http:// on loopback or a private IPv4 address." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Credentials in WebDriverAgent URLs are refused." };
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    return { ok: false, error: "Arbitrary URL paths on WebDriverAgent endpoints are refused." };
  }
  if (!isAllowedPhoneNumericAddress(parsed.hostname)) {
    return {
      ok: false,
      error: `Refusing non-private or DNS WebDriverAgent host '${parsed.hostname}'; use 127.0.0.1 or a numeric private IPv4 address.`,
    };
  }
  const port = Number(parsed.port || "8100");
  if (!(Number.isInteger(port) && port >= 1024 && port <= 65535)) {
    return { ok: false, error: "WebDriverAgent port must be between 1024 and 65535." };
  }
  return { ok: true, origin: `http://${parsed.hostname}:${port}`, host: parsed.hostname, port };
}

/** Validates Android Wireless debugging pairing parameters (numeric private IPv4, port, 6-digit code). */
export function validateAndroidWirelessPairing(input: {
  host: string;
  pairingPort: number;
  connectionPort: number;
  pairingCode: string;
}): { ok: true } | { ok: false; error: string } {
  if (!isAllowedPhoneNumericAddress(input.host)) {
    return { ok: false, error: "Android Wireless debugging requires a numeric private IPv4 address." };
  }
  if (
    !Number.isInteger(input.pairingPort) ||
    input.pairingPort < 1024 ||
    input.pairingPort > 65535 ||
    !Number.isInteger(input.connectionPort) ||
    input.connectionPort < 1024 ||
    input.connectionPort > 65535
  ) {
    return { ok: false, error: "Android Wireless debugging ports must be between 1024 and 65535." };
  }
  if (!/^\d{6}$/u.test(input.pairingCode.trim())) {
    return { ok: false, error: "Android Wireless debugging pairing code must be a 6-digit code." };
  }
  return { ok: true };
}

/** Validates text before typing on Android ADB (ASCII only, rejects `%s` which Android treats as space). */
export function validateAndroidTypedText(text: string): { ok: true } | { ok: false; error: string } {
  if (!text) return { ok: false, error: "Typed text must be non-empty." };
  if (text.includes("%s")) {
    return {
      ok: false,
      error: "Literal '%s' is refused because Android input interprets '%s' as a space.",
    };
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      return { ok: false, error: "Only printable ASCII characters may be typed through Android ADB." };
    }
  }
  return { ok: true };
}

export function normalizeControlSignature(elements: readonly PhoneControlElement[]): string {
  return elements
    .map((e) => `${e.id}:${e.role}:${e.label.trim()}`)
    .sort()
    .join("|");
}

/**
 * Verifies pre-dispatch screen observation rules (lock state, password screen, observation freshness,
 * pixel-drift binding except for `home`/`back` navigation with matching foreground app, dimensions
 * and controls, and target element safety).
 */
export function verifyPhoneActionPreconditions(input: {
  action: PhoneControlAction;
  approvedObservation: PhoneScreenObservation;
  liveObservation: PhoneScreenObservation;
  now: number;
}): { ok: true } | { ok: false; error: string } {
  const { action, approvedObservation, liveObservation, now } = input;
  if (now - approvedObservation.capturedAt > PHONE_OBSERVATION_MAX_AGE_MS) {
    return { ok: false, error: "Screen observation expired (older than 30 seconds); capture a fresh screen first." };
  }
  if (
    liveObservation.sessionId !== approvedObservation.sessionId ||
    liveObservation.observationId !== approvedObservation.observationId
  ) {
    return { ok: false, error: "Observation session or ID mismatch." };
  }
  if (liveObservation.lockState !== "unlocked" || liveObservation.isPasswordScreen) {
    return {
      ok: false,
      error: "Phone screen is locked, in an unknown lock state, or showing a password/authentication screen.",
    };
  }

  const pixelsChanged = liveObservation.pixelDigest !== approvedObservation.pixelDigest;
  if (pixelsChanged) {
    const canTolerateDrift =
      action.kind === "navigate" &&
      Boolean(liveObservation.foregroundApp.trim()) &&
      liveObservation.foregroundApp !== "unknown" &&
      liveObservation.foregroundApp === approvedObservation.foregroundApp &&
      liveObservation.dimensions.width === approvedObservation.dimensions.width &&
      liveObservation.dimensions.height === approvedObservation.dimensions.height &&
      normalizeControlSignature(liveObservation.elements) ===
        normalizeControlSignature(approvedObservation.elements);
    if (!canTolerateDrift) {
      return {
        ok: false,
        error: "Screen pixels changed since the approved observation; re-read the screen before acting.",
      };
    }
  }

  if (action.kind === "tap") {
    const target = liveObservation.elements.find((e) => e.id === action.targetId);
    if (!target || !target.label.trim() || target.role === "secure-textfield") {
      return {
        ok: false,
        error: "Model taps require a labelled, non-secure interactive control.",
      };
    }
  } else if (action.kind === "type") {
    const target = liveObservation.elements.find((e) => e.id === action.targetId);
    if (!target || target.role !== "textfield" || !target.focused) {
      return {
        ok: false,
        error: "Typing requires a verified focused non-secure text field.",
      };
    }
    const textCheck = validateAndroidTypedText(action.text);
    if (!textCheck.ok) return textCheck;
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------------------------
// Product wiring (specs/orvlet-engine-tensorfold-rows-1702-1706.md, "Row 1706: product path").
// ---------------------------------------------------------------------------------------------

/** The durable key of one conversation: its workspace identity (or path) and its session id. */
export function phoneConversationKey(workspaceKey: string, sessionId: string): string {
  return `${workspaceKey.trim()}\u0000${sessionId.trim()}`;
}

/** The grant as the runtime sees it (never the pairing code; device id only). */
export const phoneControlGrantViewSchema = z
  .object({
    platform: z.enum(["android-adb", "iphone-wda"]),
    device: z.string().min(1).max(256),
    expiresAt: z.number().int().nonnegative(),
    actionsRemaining: z.number().int().min(0).max(PHONE_GRANT_MAX_ACTIONS),
  })
  .strict();
export type PhoneControlGrantView = z.infer<typeof phoneControlGrantViewSchema>;

/**
 * Runtime preference of a phone-local conversation. Present only when the conversation is locked;
 * `grant` only while an `Allow this chat` grant is active.
 */
export const phoneControlRuntimePreferenceSchema = z
  .object({
    localOnly: z.literal(true),
    grant: phoneControlGrantViewSchema.optional(),
  })
  .strict();
export type PhoneControlRuntimePreference = z.infer<typeof phoneControlRuntimePreferenceSchema>;

const phoneElementSchema = z
  .object({
    id: z.string().min(1).max(32),
    label: z.string().max(200),
    role: z.enum(["button", "textfield", "secure-textfield", "link", "static", "navigation"]),
    bounds: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).strict(),
    focused: z.boolean().optional(),
  })
  .strict();

export const phoneControlActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("tap"), targetId: z.string().min(1).max(32) }).strict(),
  z.object({ kind: z.literal("type"), targetId: z.string().min(1).max(32), text: z.string().min(1).max(500) }).strict(),
  z
    .object({
      kind: z.literal("swipe"),
      fromX: z.number().finite().min(0).max(100_000),
      fromY: z.number().finite().min(0).max(100_000),
      toX: z.number().finite().min(0).max(100_000),
      toY: z.number().finite().min(0).max(100_000),
    })
    .strict(),
  z.object({ kind: z.literal("navigate"), button: z.enum(["home", "back"]) }).strict(),
]);

/** Agent → owning Local Host: read the granted phone's screen, or dispatch one verified action. */
export const orvletPhoneControlExecuteParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    workspacePath: z.string().min(1).optional(),
    workspaceIdentity: z.string().min(1).optional(),
    remoteSessionId: z.string().min(1).optional(),
    command: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("observe") }).strict(),
      z.object({ kind: z.literal("act"), observationId: z.string().min(1).max(128), action: phoneControlActionSchema }).strict(),
    ]),
  })
  .strict();
export type OrvletPhoneControlExecuteParams = z.infer<typeof orvletPhoneControlExecuteParamsSchema>;

/** Agent → owning Local Host: may this conversation read another conversation's history? */
export const orvletPhoneControlReadableParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    workspacePath: z.string().min(1).optional(),
    workspaceIdentity: z.string().min(1).optional(),
    remoteSessionId: z.string().min(1).optional(),
    targetSessionId: z.string().min(1).max(256),
  })
  .strict();
export type OrvletPhoneControlReadableParams = z.infer<typeof orvletPhoneControlReadableParamsSchema>;
export const orvletPhoneControlReadableResultSchema = z.object({ readable: z.boolean() }).strict();

/** Bounded accessible labels and bounds only; never screenshot bytes. */
export const phoneObservationViewSchema = z
  .object({
    observationId: z.string().min(1).max(128),
    foregroundApp: z.string().max(256),
    lockState: z.enum(["unlocked", "locked", "unknown"]),
    isPasswordScreen: z.boolean(),
    dimensions: z.object({ width: z.number(), height: z.number() }).strict(),
    elements: z.array(phoneElementSchema).max(200),
  })
  .strict();
export type PhoneObservationView = z.infer<typeof phoneObservationViewSchema>;

export const orvletPhoneControlExecuteResultSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      observation: phoneObservationViewSchema,
      dispatchedActions: z.number().int().min(0).max(PHONE_GRANT_MAX_ACTIONS),
      actionsRemaining: z.number().int().min(0).max(PHONE_GRANT_MAX_ACTIONS),
      expiresAt: z.number().int().nonnegative(),
      pausedForUnchanged: z.boolean(),
    })
    .strict(),
  z.object({ ok: z.literal(false), error: z.string().max(2_000) }).strict(),
]);
export type OrvletPhoneControlExecuteResult = z.infer<typeof orvletPhoneControlExecuteResultSchema>;

/** UI ↔ Host: the state of one conversation's phone control. */
export interface PhoneControlConversationView {
  phoneLocalOnly: boolean;
  grant?: PhoneControlGrantView & { grantedAt: number; dispatchedActions: number; pausedForUnchanged: boolean };
}

/** Allow this chat: the device the user chose. Android: an `adb devices` serial; iPhone: a WDA URL. */
export const phoneControlAllowRequestSchema = z
  .object({
    platform: z.enum(["android-adb", "iphone-wda"]),
    device: z.string().trim().min(1).max(256),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.platform === "iphone-wda") {
      const checked = validateWebDriverAgentEndpoint(value.device);
      if (!checked.ok) context.addIssue({ code: "custom", message: checked.error, path: ["device"] });
    } else if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(value.device)) {
      context.addIssue({ code: "custom", message: "Choose an Android device serial from adb devices.", path: ["device"] });
    }
  });
export type PhoneControlAllowRequest = z.infer<typeof phoneControlAllowRequestSchema>;

/** A provider base URL that stays on this Mac (loopback only; a LAN host is not local). */
export function isPhoneLocalProviderBaseUrl(baseUrl: string | null | undefined): boolean {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return false;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
    return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(host);
  } catch {
    return false;
  }
}

/** Tools never offered to a phone-local conversation (web, browser and cross-chat retrieval). */
export const PHONE_LOCAL_REFUSED_TOOL_NAMES: readonly string[] = [
  "WebSearch",
  "WebFetch",
  "SearchSessions",
  "ReadSessionContext",
];

// Android uiautomator, keyguard and WebDriverAgent parsers (row 1706).
export * from "./phone-control-parsers.js";
export type { PhoneControlElement, PhonePlatform, PhoneScreenObservation } from "./phone-control-types.js";
