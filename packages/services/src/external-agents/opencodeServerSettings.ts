// Host-side state for OpenCode's existing HTTP server (row 3114; specs/external-agents.md,
// "OpenCode's existing server"). The password lives only in the Host credential store; the stored
// map keeps the URL, its opaque reference and the last checked gate. No probe runs unless the
// caller asks for one, and a failed refresh retains the last successful catalog in memory.
import {
  classifyOpenCodeServerVersion,
  openCodeServerCredentialKey,
  openCodeServerSettingsSchema,
  validateOpenCodeServerUrl,
  type OpenCodeServerCatalog,
  type OpenCodeServerSettings,
  type OpenCodeServerStatus,
  type OpenCodeServerView,
} from "@orvlet/shared/opencode-server";
import type { ICredentialService } from "../credential/credential.js";
import {
  OpenCodeServerError,
  probeOpenCodeServer,
  refreshOpenCodeServerCatalog,
  type OpenCodeServerFetch,
} from "./opencodeServerClient.js";

export interface OpenCodeServerAccessOptions {
  /** Current `opencodeServers` map, already parsed tolerantly. */
  readSettings(): Promise<Record<string, OpenCodeServerSettings>>;
  /** One locked read-modify-write of the map; an empty map removes the key. */
  writeSettings(change: (current: Record<string, OpenCodeServerSettings>) => Record<string, OpenCodeServerSettings>): Promise<void>;
  credentials?: Pick<ICredentialService, "load" | "loadStored" | "save" | "delete">;
  fetchImpl?: OpenCodeServerFetch;
}

export interface OpenCodeServerAccess {
  status(id: string): Promise<OpenCodeServerStatus>;
  view(id: string): Promise<OpenCodeServerView>;
  save(input: { id: string; url: string; password?: string }): Promise<OpenCodeServerView>;
  test(input: { id: string }): Promise<OpenCodeServerView>;
  refresh(input: { id: string }): Promise<OpenCodeServerView>;
  remove(input: { id: string }): Promise<OpenCodeServerView>;
}

function requireOpenCodeId(id: string) {
  if (id !== "opencode") {
    throw new Error("OpenCode's existing server is configured on the built-in OpenCode entry.");
  }
}

export function createOpenCodeServerAccess(options: OpenCodeServerAccessOptions): OpenCodeServerAccess {
  /** Display-only last successful catalog, per agent; never a second source of truth. */
  const catalogs = new Map<string, OpenCodeServerCatalog>();

  const settingsOf = async (id: string): Promise<OpenCodeServerSettings | undefined> => {
    try {
      return (await options.readSettings())[id];
    } catch {
      // The agent list reports the file error; a bad server map leaves this card unset.
      return undefined;
    }
  };

  const ownsCredential = (settings: OpenCodeServerSettings | undefined): boolean => {
    if (!settings?.credentialRef) return false;
    const check = validateOpenCodeServerUrl(settings.url);
    return Boolean(check.ok && check.normalized && settings.credentialRef === openCodeServerCredentialKey("opencode", check.normalized));
  };

  const storedPassword = async (settings: OpenCodeServerSettings | undefined): Promise<string | undefined> => {
    if (!settings?.credentialRef || !options.credentials) return undefined;
    if (!ownsCredential(settings)) {
      throw new Error("The OpenCode credential reference does not match the configured server.");
    }
    try {
      const value = options.credentials.loadStored
        ? await options.credentials.loadStored(settings.credentialRef)
        : await options.credentials.load(settings.credentialRef);
      return value ?? undefined;
    } catch {
      return undefined;
    }
  };

  const probe = async (url: string, password: string | undefined) =>
    probeOpenCodeServer({
      url,
      ...(password ? { password } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });

  const statusFor = async (id: string): Promise<OpenCodeServerStatus> => {
    const settings = await settingsOf(id);
    const hasPassword = Boolean(await storedPassword(settings));
    if (!settings) {
      return {
        configured: false,
        hasPassword: false,
        support: "unverified",
        message: "No OpenCode server is configured. Orvlet can use one that is already running.",
        planAgent: "plan",
        defaultAgent: "build",
      };
    }
    const support = settings.support ?? "unverified";
    const message = settings.version
      ? classifyOpenCodeServerVersion(settings.version).message
      : "Not checked yet; use Test connection or Refresh.";
    return {
      configured: true,
      url: settings.url,
      hasPassword,
      ...(settings.version ? { version: settings.version } : {}),
      ...(settings.line ? { line: settings.line } : {}),
      support,
      message,
      ...(settings.checkedAt ? { checkedAt: settings.checkedAt } : {}),
      planAgent: "plan",
      defaultAgent: "build",
    };
  };

  const view = async (id: string): Promise<OpenCodeServerView> => {
    const catalog = catalogs.get(id);
    return { status: await statusFor(id), ...(catalog ? { catalog } : {}) };
  };

  return {
    status: statusFor,
    view,

    async save({ id, url, password }) {
      requireOpenCodeId(id);
      const check = validateOpenCodeServerUrl(url);
      if (!check.ok || !check.normalized) throw new OpenCodeServerError("url", check.message);
      const normalized = check.normalized;
      const current = await settingsOf(id);
      const credentialRef = openCodeServerCredentialKey(id, normalized);
      if (current?.credentialRef && !ownsCredential(current)) throw new Error("The OpenCode credential reference does not match the configured server.");
      if (password && !options.credentials) {
        throw new Error("Saving an OpenCode server password requires the Host's credential store.");
      }
      let effective: string | undefined;
      if (password === undefined) {
        effective =
          current?.credentialRef === credentialRef && current?.url === normalized
            ? await storedPassword(current)
            : undefined;
      } else {
        effective = password === "" ? undefined : password;
      }
      const probed = await probe(normalized, effective);
      const next = openCodeServerSettingsSchema.parse({
        url: normalized,
        ...(effective ? { credentialRef } : {}),
        version: probed.version,
        ...(probed.gate.line ? { line: probed.gate.line } : {}),
        support: probed.gate.support,
        checkedAt: new Date().toISOString(),
      });
      // The credential is written before the file that references it; a failed probe wrote neither.
      if (password !== undefined && options.credentials) {
        if (password === "") {
          if (current?.credentialRef) await options.credentials.delete(current.credentialRef);
        } else {
          await options.credentials.save(credentialRef, password);
        }
      }
      await options.writeSettings((settings) => ({ ...settings, [id]: next }));
      if (current?.credentialRef && current.credentialRef !== credentialRef && options.credentials) {
        // A different origin must never reuse the old value; do not leave the orphan behind.
        await options.credentials.delete(current.credentialRef);
      }
      if (current?.url !== normalized) catalogs.delete(id);
      return view(id);
    },

    async test({ id }) {
      requireOpenCodeId(id);
      const current = await settingsOf(id);
      if (!current) throw new Error("Configure an OpenCode server URL before testing it.");
      const probed = await probe(current.url, await storedPassword(current));
      const next = openCodeServerSettingsSchema.parse({
        ...current,
        url: probed.url,
        version: probed.version,
        ...(probed.gate.line ? { line: probed.gate.line } : {}),
        support: probed.gate.support,
        checkedAt: new Date().toISOString(),
      });
      await options.writeSettings((settings) => ({ ...settings, [id]: next }));
      return view(id);
    },

    async refresh({ id }) {
      requireOpenCodeId(id);
      const current = await settingsOf(id);
      if (!current) throw new Error("Configure an OpenCode server URL before refreshing it.");
      const password = await storedPassword(current);
      try {
        const probed = await probe(current.url, password);
        if (!probed.gate.line) throw new OpenCodeServerError("version", probed.gate.message);
        const catalog = await refreshOpenCodeServerCatalog({
          url: probed.url,
          ...(password ? { password } : {}),
          line: probed.gate.line,
          version: probed.version,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        });
        const next = openCodeServerSettingsSchema.parse({
          ...current,
          url: probed.url,
          version: probed.version,
          line: probed.gate.line,
          support: probed.gate.support,
          checkedAt: new Date().toISOString(),
        });
        await options.writeSettings((settings) => ({ ...settings, [id]: next }));
        catalogs.set(id, catalog);
        return { status: await statusFor(id), catalog };
      } catch (error) {
        // The last successful catalog stays visible; neither it nor the saved version is replaced.
        const catalog = catalogs.get(id);
        return {
          status: await statusFor(id),
          ...(catalog ? { catalog } : {}),
          refreshError: error instanceof Error ? error.message : String(error),
        } satisfies OpenCodeServerView;
      }
    },

    async remove({ id }) {
      requireOpenCodeId(id);
      let credentialRef: string | undefined;
      await options.writeSettings((settings) => {
        credentialRef = ownsCredential(settings[id]) ? settings[id]?.credentialRef : undefined;
        delete settings[id];
        return settings;
      });
      if (credentialRef && options.credentials) {
        try {
          await options.credentials.delete(credentialRef);
        } catch {
          // The URL and gate state are gone; an unreadable credential store must not undo that.
        }
      }
      catalogs.delete(id);
      return view(id);
    },
  };
}
