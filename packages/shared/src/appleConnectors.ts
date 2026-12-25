/**
 * Apple data connectors (Calendar, Reminders, Contacts and the app connectors Notes, Mail,
 * Messages, Maps, Music, Shortcuts) shared by Electron Main, the Local Host,
 * the agent runtime and the renderer. Behavior is specified in specs/apple-connectors.md.
 */
import { z } from "zod";

export const APPLE_CONNECTOR_IDS = [
  "calendar",
  "reminders",
  "contacts",
  "notes",
  "mail",
  "messages",
  "maps",
  "music",
  "shortcuts",
] as const;
export type AppleConnectorId = (typeof APPLE_CONNECTOR_IDS)[number];

/** Name of the built-in stdio MCP server that exposes the enabled connectors. */
export const APPLE_DATA_MCP_SERVER_NAME = "apple_data";

/** Environment variable Main uses to hand the helper path to each window's Host. */
export const APPLE_DATA_HELPER_PATH_ENV = "ORVLET_APPLE_DATA_HELPER_PATH";
/** The native image helper (ImageIO + vImage + Vision; specs/native-image-helper-row2835.md). */
export const IMAGE_HELPER_PATH_ENV = "ORVLET_IMAGE_HELPER_PATH";

export function isAppleConnectorId(value: unknown): value is AppleConnectorId {
  return typeof value === "string" && (APPLE_CONNECTOR_IDS as readonly string[]).includes(value);
}

/** Known connector ids from a stored setting, in canonical order; unknown ids are ignored. */
export function normalizeAppleConnectorIds(values: readonly unknown[] | undefined): AppleConnectorId[] {
  const enabled = new Set((values ?? []).filter(isAppleConnectorId));
  return APPLE_CONNECTOR_IDS.filter((id) => enabled.has(id));
}

export const APPLE_CONNECTOR_TOOLS: Record<AppleConnectorId, readonly string[]> = {
  calendar: ["calendar_list_events", "calendar_create_event"],
  reminders: ["reminders_list", "reminders_create"],
  contacts: ["contacts_search"],
  notes: ["notes_search", "notes_read", "notes_create"],
  mail: ["mail_search", "mail_read", "mail_create_draft"],
  messages: ["messages_list_chats", "messages_read", "messages_send"],
  maps: ["maps_search", "maps_directions_link"],
  music: ["music_now_playing", "music_control"],
  shortcuts: ["shortcuts_list", "shortcuts_run"],
};

/**
 * Connector tools that ask every time, in every mode (Full access and Plan included), and never
 * offer an "always" choice: sending a message cannot be undone.
 */
export const APPLE_DATA_ALWAYS_ASK_TOOLS: readonly string[] = ["messages_send"];

/**
 * Connector tools that reach the network (directly or through a macOS service) and are refused
 * while Work offline is on (specs/offline-mode.md): Maps search goes to Apple, sending an iMessage
 * goes through Messages, a shortcut can do anything, and Music's play can start streaming.
 */
export const APPLE_DATA_NETWORK_TOOLS: readonly string[] = ["maps_search", "messages_send", "shortcuts_run", "music_control"];

/** File name of the bundled Apple data helper binary. */
export const APPLE_DATA_HELPER_BINARY = "orvlet-apple-data";

/**
 * Whether an MCP server is Orvlet's Apple data helper: by the binary it runs (the bundled
 * `orvlet-apple-data`, whatever the server is called), or by the reserved server name. Pure.
 */
export function isAppleDataHelperServer(server: { serverName: string; command?: string | undefined }): boolean {
  const command = server.command?.trim() ?? "";
  const binary = command.split("/").pop() ?? "";
  return binary === APPLE_DATA_HELPER_BINARY || server.serverName === APPLE_DATA_MCP_SERVER_NAME;
}

/** The refusal of a connector tool while Work offline is on, or null when it may run. Pure. */
export function appleDataOfflineRefusal(
  server: { serverName: string; command?: string | undefined },
  toolName: string,
  offline: boolean,
): string | null {
  if (!offline || !APPLE_DATA_NETWORK_TOOLS.includes(toolName) || !isAppleDataHelperServer(server)) return null;
  return `Work offline is on, so ${toolName} is not run: it reaches the network through macOS. Turn off Work offline to use it.`;
}

/** Whether a call must be confirmed every time, whatever rules or earlier answers say. Pure. */
export function isAppleDataAlwaysAskTool(server: { serverName: string; command?: string | undefined }, toolName: string): boolean {
  return APPLE_DATA_ALWAYS_ASK_TOOLS.includes(toolName) && isAppleDataHelperServer(server);
}

/** What each connector needs from macOS (specs/apple-connectors.md, "Permissions"). */
export const APPLE_CONNECTOR_PERMISSION: Record<
  AppleConnectorId,
  "privacy" | "automation" | "full-disk-access" | "none"
> = {
  calendar: "privacy",
  reminders: "privacy",
  contacts: "privacy",
  notes: "automation",
  mail: "automation",
  messages: "full-disk-access",
  maps: "none",
  music: "automation",
  shortcuts: "none",
};

export const appleConnectorAuthorizationSchema = z.enum([
  "notDetermined",
  "granted",
  "writeOnly",
  "denied",
  "restricted",
  // An Automation permission cannot be read while its app is not running.
  "unknown",
]);
export type AppleConnectorAuthorization = z.infer<typeof appleConnectorAuthorizationSchema>;

/** One line printed by `orvlet-apple-data status` and `request`. */
export const appleDataHelperStatusSchema = z.object({
  calendar: appleConnectorAuthorizationSchema,
  reminders: appleConnectorAuthorizationSchema,
  contacts: appleConnectorAuthorizationSchema,
  // App connectors; an older helper does not report them.
  notes: appleConnectorAuthorizationSchema.optional(),
  mail: appleConnectorAuthorizationSchema.optional(),
  /** Reading Messages: Full Disk Access. */
  messages: appleConnectorAuthorizationSchema.optional(),
  /** Sending with Messages: Automation permission for Messages. */
  messages_send: appleConnectorAuthorizationSchema.optional(),
  maps: appleConnectorAuthorizationSchema.optional(),
  music: appleConnectorAuthorizationSchema.optional(),
  shortcuts: appleConnectorAuthorizationSchema.optional(),
});
export type AppleDataHelperStatus = z.infer<typeof appleDataHelperStatusSchema>;

export interface AppleConnectorsStatus {
  supported: boolean;
  /** English reason when unsupported or the helper is unavailable. */
  unsupportedReason?: string;
  helperAvailable: boolean;
  authorization?: AppleDataHelperStatus;
  /**
   * Connectors whose privacy usage description is missing from the running app's Info.plist:
   * macOS cannot show the prompt for them, so Orvlet does not ask.
   */
  usageDescriptionMissing: AppleConnectorId[];
  /** The app macOS attributes the permission to (development: the Electron binary). */
  permissionOwner?: string;
  error?: string;
}

/** Info.plist key macOS requires before it can prompt for each connector. */
export const APPLE_CONNECTOR_USAGE_DESCRIPTION_KEYS: Record<AppleConnectorId, string | null> = {
  calendar: "NSCalendarsFullAccessUsageDescription",
  reminders: "NSRemindersFullAccessUsageDescription",
  contacts: "NSContactsUsageDescription",
  // Automation (Apple Events) for Notes, Mail, Music and sending with Messages.
  notes: "NSAppleEventsUsageDescription",
  mail: "NSAppleEventsUsageDescription",
  messages: "NSAppleEventsUsageDescription",
  music: "NSAppleEventsUsageDescription",
  // No macOS prompt is involved.
  maps: null,
  shortcuts: null,
};

export const APPLE_CONNECTOR_USAGE_DESCRIPTIONS: Record<AppleConnectorId, string> = {
  calendar:
    "Orvlet reads your calendar events when a task you started uses the Calendar connector. Events stay on this Mac except inside requests to the model provider you chose.",
  reminders:
    "Orvlet reads your reminders, and creates one when a task you started uses the Reminders connector (following your approval settings).",
  contacts:
    "Orvlet searches your contacts when a task you started uses the Contacts connector. Results stay on this Mac except inside requests to the model provider you chose.",
  notes: "Orvlet controls Notes, Mail, Music and Messages only when a task you started uses that connector; changes follow your approval settings, and sending a message always asks.",
  mail: "Orvlet controls Notes, Mail, Music and Messages only when a task you started uses that connector; changes follow your approval settings, and sending a message always asks.",
  messages: "Orvlet controls Notes, Mail, Music and Messages only when a task you started uses that connector; changes follow your approval settings, and sending a message always asks.",
  music: "Orvlet controls Notes, Mail, Music and Messages only when a task you started uses that connector; changes follow your approval settings, and sending a message always asks.",
  maps: "",
  shortcuts: "",
};

/** Session runtime preference computed by the Host (absent means no connector). */
export const appleDataRuntimePreferenceSchema = z.object({
  connectors: z.array(z.enum(APPLE_CONNECTOR_IDS)).min(1).max(APPLE_CONNECTOR_IDS.length),
  helperPath: z.string().min(1).max(4096),
});
export type AppleDataRuntimePreference = z.infer<typeof appleDataRuntimePreferenceSchema>;

/** The built-in stdio MCP server entry for the enabled connectors. */
export function buildAppleDataMcpServerConfig(preference: AppleDataRuntimePreference): {
  type: "stdio";
  command: string;
  args: string[];
} {
  return {
    type: "stdio",
    command: preference.helperPath,
    args: ["mcp", "--connectors", normalizeAppleConnectorIds(preference.connectors).join(",")],
  };
}
