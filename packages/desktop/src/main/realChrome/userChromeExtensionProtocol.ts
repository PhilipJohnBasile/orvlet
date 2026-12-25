import { createHash } from "node:crypto";
import { z } from "zod";

export const USER_CHROME_EXTENSION_PROTOCOL_VERSION = 1 as const;

export const CHROME_DEBUGGER_COMMANDS = [
  "Target.setDiscoverTargets",
  "Target.createTarget",
  "Target.attachToTarget",
  "Target.detachFromTarget",
  "Target.activateTarget",
  "Target.closeTarget",
  "Target.getTargets",
  "Page.enable",
  "Page.navigate",
  "Page.getNavigationHistory",
  "Page.navigateToHistoryEntry",
  "Page.reload",
  "Page.handleJavaScriptDialog",
  "Page.captureScreenshot",
  "Page.getLayoutMetrics",
  "Page.getFrameTree",
  "Page.createIsolatedWorld",
  "Runtime.enable",
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "Runtime.releaseObject",
  "Runtime.terminateExecution",
  "Network.enable",
  "Network.getResponseBody",
  "Log.enable",
  "DOM.enable",
  "DOM.describeNode",
  "DOM.getContentQuads",
  "DOM.getNodeForLocation",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Emulation.clearDeviceMetricsOverride",
  "Emulation.setDeviceMetricsOverride",
  "Emulation.setEmulatedMedia",
] as const;

export const CHROME_DEBUGGER_EVENTS = [
  "Page.loadEventFired",
  "Page.frameNavigated",
  "Page.javascriptDialogOpening",
  "Page.javascriptDialogClosed",
  "Runtime.consoleAPICalled",
  "Runtime.exceptionThrown",
  "Log.entryAdded",
  "Network.requestWillBeSent",
  "Network.requestWillBeSentExtraInfo",
  "Network.responseReceived",
  "Network.responseReceivedExtraInfo",
  "Network.loadingFinished",
  "Network.loadingFailed",
  "Target.targetDestroyed",
  "Target.detachedFromTarget",
  "Target.targetInfoChanged",
] as const;

const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const idSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const recordSchema = z.record(z.string(), z.unknown());

export const userChromeExtensionPairingDetailsSchema = z
  .object({
    version: z.literal(USER_CHROME_EXTENSION_PROTOCOL_VERSION),
    endpoint: z.string().url(),
    token: tokenSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const endpoint = new URL(value.endpoint);
    const port = Number(endpoint.port);
    if (
      endpoint.protocol !== "ws:" ||
      endpoint.hostname !== "127.0.0.1" ||
      !Number.isInteger(port) ||
      port < 1024 ||
      port > 65_535 ||
      endpoint.pathname !== "/orvlet-browser-use" ||
      endpoint.search ||
      endpoint.hash
    ) {
      context.addIssue({ code: "custom", message: "Pairing must use the local Orvlet socket." });
    }
  });

export type UserChromeExtensionPairingDetails = z.infer<
  typeof userChromeExtensionPairingDetailsSchema
>;

export const userChromeExtensionHelloSchema = z
  .object({
    type: z.literal("hello"),
    version: z.literal(USER_CHROME_EXTENSION_PROTOCOL_VERSION),
    token: tokenSchema,
    extensionVersion: z.string().min(1).max(64),
  })
  .strict();

export const PAGE_TEXT_LIMIT = 100_000;
export const PAGE_TAB_LIMIT = 200;

export const userChromeTabInfoSchema = z
  .object({
    tabId: z.number().int().nonnegative(),
    title: z.string().max(300),
    url: z.string().max(2048),
  })
  .strict();

export const userChromePageSchema = z
  .object({
    title: z.string().max(300),
    url: z.string().max(2048),
    text: z.string().max(PAGE_TEXT_LIMIT).optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

export type UserChromeTabInfo = z.infer<typeof userChromeTabInfoSchema>;
export type UserChromePage = z.infer<typeof userChromePageSchema>;

export const userChromePageRequestSchema = z
  .object({
    type: z.literal("pageRequest"),
    id: idSchema,
    op: z.enum(["listTabs", "tabText"]),
    tabId: z.number().int().nonnegative().optional(),
  })
  .strict();

export const userChromePageResponseSchema = z
  .object({
    type: z.literal("pageResponse"),
    id: idSchema,
    tabs: z.array(userChromeTabInfoSchema).max(PAGE_TAB_LIMIT).optional(),
    page: userChromePageSchema.optional(),
    error: z.string().max(1024).optional(),
  })
  .strict();

export const userChromePageShareSchema = z
  .object({
    type: z.literal("pageShare"),
    kind: z.enum(["selection", "ask"]),
    page: userChromePageSchema,
  })
  .strict();

export const userChromeExtensionInboundMessageSchema = z.discriminatedUnion("type", [
  userChromePageResponseSchema,
  userChromePageShareSchema,
  userChromeExtensionHelloSchema,
  z
    .object({
      type: z.literal("response"),
      id: idSchema,
      result: z.unknown().optional(),
      error: z.string().max(4096).optional(),
    })
    .strict()
    .refine((value) => value.error === undefined || value.result === undefined),
  z
    .object({
      type: z.literal("event"),
      method: z.enum(CHROME_DEBUGGER_EVENTS),
      params: recordSchema,
      sessionId: z.string().min(1).max(128).optional(),
    })
    .strict(),
  z.object({ type: z.literal("pong") }).strict(),
]);

export const userChromeExtensionCommandSchema = z
  .object({
    type: z.literal("command"),
    id: idSchema,
    method: z.enum(CHROME_DEBUGGER_COMMANDS),
    params: recordSchema,
    sessionId: z.string().min(1).max(128).optional(),
  })
  .strict();

export const userChromeExtensionOutboundMessageSchema = z.discriminatedUnion("type", [
  userChromePageRequestSchema,
  userChromeExtensionCommandSchema,
  z.object({ type: z.literal("ping") }).strict(),
  z
    .object({
      type: z.literal("helloAck"),
      version: z.literal(USER_CHROME_EXTENSION_PROTOCOL_VERSION),
    })
    .strict(),
]);

export type UserChromeExtensionInboundMessage = z.infer<
  typeof userChromeExtensionInboundMessageSchema
>;
export type UserChromeExtensionOutboundMessage = z.infer<
  typeof userChromeExtensionOutboundMessageSchema
>;

export function encodeUserChromeExtensionPairingCode(
  details: UserChromeExtensionPairingDetails,
): string {
  return Buffer.from(JSON.stringify(userChromeExtensionPairingDetailsSchema.parse(details))).toString(
    "base64url",
  );
}

export function decodeUserChromeExtensionPairingCode(code: string): UserChromeExtensionPairingDetails {
  if (code.length > 2048 || !/^[A-Za-z0-9_-]+$/u.test(code)) {
    throw new Error("The pairing code is invalid or has expired.");
  }
  try {
    const decoded = Buffer.from(code, "base64url").toString("utf8");
    return userChromeExtensionPairingDetailsSchema.parse(JSON.parse(decoded) as unknown);
  } catch {
    throw new Error("The pairing code is invalid or has expired.");
  }
}

/** Chrome derives an unpacked extension ID from the public key in its manifest. */
export function chromeExtensionIdFromManifestKey(value: unknown): string {
  if (typeof value !== "string" || value.length < 40 || value.length > 4096) {
    throw new Error("The Orvlet Chrome extension manifest has no valid public key.");
  }
  const key = Buffer.from(value, "base64");
  if (key.length < 32) throw new Error("The Orvlet Chrome extension public key is invalid.");
  const digest = createHash("sha256").update(key).digest();
  return [...digest.subarray(0, 16)]
    .map((byte) => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15)))
    .join("");
}
