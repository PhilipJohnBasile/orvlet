// Browser permissions for the agent (specs/browser-use.md, "Agent browser permissions"; row 1806):
// defaults and per-site exceptions, set separately for Browse, Download and Upload, each Requires
// approval, Always allow or Block. User level only (`~/.orvlet/cli/browser-agent-permissions.json`);
// pages and repositories cannot change it. Pure: no file system or process access.
import { z } from "zod";

export const BROWSER_AGENT_PERMISSIONS_FILE_NAME = "browser-agent-permissions.json";
export const BROWSER_AGENT_PERMISSIONS_PATH_SEGMENTS = [".orvlet", "cli", BROWSER_AGENT_PERMISSIONS_FILE_NAME] as const;
export const BROWSER_AGENT_ACTIONS = ["browse", "download", "upload"] as const;
export type BrowserAgentAction = (typeof BROWSER_AGENT_ACTIONS)[number];
export const BROWSER_AGENT_SETTINGS = ["ask", "allow", "block"] as const;
export type BrowserAgentSetting = (typeof BROWSER_AGENT_SETTINGS)[number];

export const BROWSER_AGENT_SETTING_LABELS: Record<BrowserAgentSetting, string> = {
  ask: "Requires approval",
  allow: "Always allow",
  block: "Block",
};
export const BROWSER_AGENT_ACTION_LABELS: Record<BrowserAgentAction, string> = {
  browse: "Browse",
  download: "Download",
  upload: "Upload",
};

export const MAX_BROWSER_AGENT_SITES = 200;

const settingSchema = z.enum(BROWSER_AGENT_SETTINGS);
const actionsSchema = z
  .object({ browse: settingSchema.optional(), download: settingSchema.optional(), upload: settingSchema.optional() })
  .strict();

/** A site key: a host name (`example.com`, covering its subdomains) or an exact IP address. */
export function browserAgentSiteKey(value: string): string | null {
  const text = value.trim().toLowerCase();
  if (!text) return null;
  try {
    const url = new URL(text.includes("://") ? text : `https://${text}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = url.hostname.replace(/\.$/u, "");
    return host.length > 0 ? host : null;
  } catch {
    return null;
  }
}

export const browserAgentPermissionsSchema = z
  .object({
    version: z.literal(1),
    defaults: z.object({ browse: settingSchema, download: settingSchema, upload: settingSchema }).strict(),
    sites: z
      .record(
        z.string().refine((key) => browserAgentSiteKey(key) === key, { message: "A site is a host name such as example.com." }),
        actionsSchema,
      )
      .refine((sites) => Object.keys(sites).length <= MAX_BROWSER_AGENT_SITES, { message: `At most ${MAX_BROWSER_AGENT_SITES} sites.` }),
  })
  .strict();
export type BrowserAgentPermissions = z.infer<typeof browserAgentPermissionsSchema>;
export type BrowserAgentSiteActions = z.infer<typeof actionsSchema>;

/** Browse asks (each step follows the task's approvals); downloads and uploads ask too until the user decides. */
export const DEFAULT_BROWSER_AGENT_PERMISSIONS: BrowserAgentPermissions = Object.freeze({
  version: 1,
  defaults: Object.freeze({ browse: "ask", download: "ask", upload: "ask" }),
  sites: Object.freeze({}),
}) as BrowserAgentPermissions;

/** What Settings reads: the stored permissions (the defaults without a file) and any problem with the file. */
export interface BrowserAgentPermissionsView {
  filePath: string;
  permissions: BrowserAgentPermissions;
  /** Present when the file exists but cannot be read or is invalid; downloads and uploads are blocked then. */
  error?: string;
}

export type ParseBrowserAgentPermissionsResult =
  | { ok: true; permissions: BrowserAgentPermissions }
  | { ok: false; error: string };

export function parseBrowserAgentPermissionsText(text: string | undefined): ParseBrowserAgentPermissionsResult {
  if (text === undefined || text.trim().length === 0) return { ok: true, permissions: DEFAULT_BROWSER_AGENT_PERMISSIONS };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `The browser permissions file is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  const parsed = browserAgentPermissionsSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `The browser permissions file is invalid at ${issue?.path.join(".") || "<root>"}: ${issue?.message ?? "unknown error"}` };
  }
  return { ok: true, permissions: parsed.data };
}

export function serializeBrowserAgentPermissions(permissions: BrowserAgentPermissions): string {
  return `${JSON.stringify(browserAgentPermissionsSchema.parse(permissions), null, 2)}\n`;
}

/** The site entry that covers `host`: the host itself or the nearest parent domain with an entry. */
export function browserAgentSiteFor(permissions: BrowserAgentPermissions, host: string): string | undefined {
  let candidate = browserAgentSiteKey(host);
  while (candidate) {
    if (Object.hasOwn(permissions.sites, candidate)) return candidate;
    const dot = candidate.indexOf(".");
    if (dot < 0) return undefined;
    candidate = candidate.slice(dot + 1);
  }
  return undefined;
}

/**
 * A local development server: `localhost`, a `*.localhost` name or a loopback address. Browsing it
 * needs no approval (row 1771) unless the user set that host to Block or Requires approval.
 */
export function isLocalDevHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.trim().toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
  return (
    name === "localhost" ||
    name.endsWith(".localhost") ||
    name === "::1" ||
    /^127(?:\.\d{1,3}){3}$/u.test(name)
  );
}

/**
 * Whether a browser-only `js` cell on `host` runs without a prompt: the user's explicit Browse setting
 * for the site wins; otherwise a local development server is allowed unless Browse defaults to
 * Block, and any other site only when Browse defaults to Always allow.
 */
export function browseNeedsNoApproval(permissions: BrowserAgentPermissions | undefined, host: string | undefined): boolean {
  const fallback = permissions ?? DEFAULT_BROWSER_AGENT_PERMISSIONS;
  const site = host ? browserAgentSiteFor(fallback, host) : undefined;
  const explicit = site ? fallback.sites[site]?.browse : undefined;
  if (explicit) return explicit === "allow";
  if (isLocalDevHost(host)) return fallback.defaults.browse !== "block";
  return fallback.defaults.browse === "allow";
}

/** The setting for `action` on `host`: the site's exception if it has one for the action, else the default. */
export function resolveBrowserAgentSetting(
  permissions: BrowserAgentPermissions,
  action: BrowserAgentAction,
  host: string | undefined,
): BrowserAgentSetting {
  if (host) {
    const site = browserAgentSiteFor(permissions, host);
    const exception = site ? permissions.sites[site]?.[action] : undefined;
    if (exception) return exception;
  }
  return permissions.defaults[action];
}

/** Sets or clears (setting null) one exception; a site left without exceptions is removed (defaults apply again). */
export function updateBrowserAgentSite(
  current: BrowserAgentPermissions,
  site: string,
  action: BrowserAgentAction,
  setting: BrowserAgentSetting | null,
): BrowserAgentPermissions {
  const key = browserAgentSiteKey(site);
  if (!key) return current;
  const sites: Record<string, BrowserAgentSiteActions> = {};
  for (const [name, actions] of Object.entries(current.sites)) sites[name] = { ...actions };
  const entry = { ...sites[key] };
  if (setting) entry[action] = setting;
  else delete entry[action];
  if (Object.keys(entry).length > 0) sites[key] = entry;
  else delete sites[key];
  return { ...current, sites };
}

/** Removes a site's exceptions; its host follows the defaults again. */
export function removeBrowserAgentSite(current: BrowserAgentPermissions, site: string): BrowserAgentPermissions {
  const key = browserAgentSiteKey(site);
  if (!key || !Object.hasOwn(current.sites, key)) return current;
  const sites = { ...current.sites };
  delete sites[key];
  return { ...current, sites };
}

// ── What a browser command does ──

export interface BrowserAgentEffect {
  action: BrowserAgentAction;
  /** The address the command goes to (Browse), when it names one. */
  url?: string;
}

/**
 * The permission-relevant effect of a browser command, or undefined: `navigate` is Browse, a
 * download wait or media download is Download, a file chooser or file selection is Upload.
 */
export function browserAgentEffectOf(command: { method: string; [key: string]: unknown }): BrowserAgentEffect | undefined {
  if (command.method === "navigate" && typeof command.url === "string") return { action: "browse", url: command.url };
  if (command.method !== "playwright") return undefined;
  const action = command.action as { name?: unknown; event?: unknown; operation?: unknown } | undefined;
  if (!action || typeof action.name !== "string") return undefined;
  if (action.name === "downloadPath") return { action: "download" };
  if (action.name === "waitForEvent") {
    if (action.event === "download") return { action: "download" };
    if (action.event === "filechooser") return { action: "upload" };
    return undefined;
  }
  if (action.name === "fileChooserSetFiles") return { action: "upload" };
  if (action.name === "locator") {
    if (action.operation === "downloadMedia") return { action: "download" };
    if (action.operation === "setInputFiles") return { action: "upload" };
  }
  return undefined;
}

const WRITE_METHODS: Readonly<Record<string, string>> = {
  click: "click",
  fill: "type text",
  type: "type text",
  press: "press a key",
  cuaKeypress: "press a key",
  select: "choose an option",
  check: "tick a box",
  drag: "drag",
  cuaDrag: "drag",
};
const WRITE_LOCATOR_OPERATIONS: Readonly<Record<string, string>> = {
  click: "click",
  dblclick: "click",
  fill: "type text",
  press: "press a key",
  selectOption: "choose an option",
  setChecked: "tick a box",
};

/**
 * The words for a click or typing step of a browser command (row 1771: these are re-checked by the
 * safety reviewer on external pages), or undefined for a command that only reads.
 */
export function browserWriteStepOf(command: { method: string; [key: string]: unknown }): string | undefined {
  if (WRITE_METHODS[command.method]) return WRITE_METHODS[command.method];
  if (command.method !== "playwright") return undefined;
  const action = command.action as { name?: unknown; operation?: unknown } | undefined;
  return action?.name === "locator" && typeof action.operation === "string" ? WRITE_LOCATOR_OPERATIONS[action.operation] : undefined;
}

export function blockedBrowserAgentMessage(action: BrowserAgentAction, host: string): string {
  return `${BROWSER_AGENT_ACTION_LABELS[action]} on ${host} is set to Block in Settings > Browser, so the step was not run. Tell the user what you needed; do not try another way around it.`;
}
