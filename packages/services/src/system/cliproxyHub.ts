// Host side of the optional CLIProxyAPI hub limits source (row 3120;
// specs/cliproxy-hub-row3120.md). The settings file holds only the URL and enable switch; the
// management key lives in the Host credential store. A read happens only when the user asks for it,
// uses the current v8 management API, makes one read-only request per account at most, refuses
// redirects and never calls a configuration, OAuth or reset operation.
import { readFile, rm } from "node:fs/promises";
import { createHubJsonReader, hubFailureMessage as errorMessage } from "./cliproxyHubHttp.js";
import {
  CLIPROXY_HUB_REPORTED_SOURCE,
  CLIPROXY_HUB_REQUEST_TIMEOUT_MS,
  CLIPROXY_HUB_READ_TIMEOUT_MS,
  CLIPROXY_HUB_MAX_ACCOUNTS,
  DEFAULT_CLIPROXY_HUB_SETTINGS,
  cliproxyHubCredentialEntrySchema,
  cliproxyHubCredentialKey,
  cliproxyHubManagementBase,
  cliproxyHubQuotaResponseSchema,
  cliproxyHubSettingsUpdateSchema,
  normalizeCliProxyHubUrl,
  parseCliProxyHubSettingsText,
  serializeCliProxyHubSettings,
  windowsFromCredentialEntry,
  windowsFromHubQuota,
  type CliProxyHubAccount,
  type CliProxyHubCredentialsResponse,
  type CliProxyHubReadResult,
  type CliProxyHubSettings,
  type CliProxyHubSettingsUpdate,
  type CliProxyHubSettingsView,
} from "@orvlet/shared/cliproxy-hub";
import type { ProviderRateLimitWindow } from "@orvlet/shared/provider-rate-limits";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import { createServiceLogger } from "../logger/serviceLogger.js";

const logger = createServiceLogger("cliproxyHub");

export interface CliProxyHubCredentialStore {
  load(key: string): Promise<string | null>;
  /** The stored text without resolving an `op://` reference; presence checks use it when present. */
  loadStored?(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface CliProxyHubAccessOptions {
  credentialStore: CliProxyHubCredentialStore;
  settingsPath: string;
  /** Test seams only. Production uses the Host process's fetch and the real clock. */
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  readTimeoutMs?: number;
  now?: () => Date;
  writeSettingsFile?: (path: string, text: string) => Promise<void>;
  deleteSettingsFile?: (path: string) => Promise<void>;
}

export interface CliProxyHubAccess {
  view(): Promise<CliProxyHubSettingsView>;
  save(update: CliProxyHubSettingsUpdate): Promise<CliProxyHubSettingsView>;
  remove(): Promise<CliProxyHubSettingsView>;
  readLimits(): Promise<CliProxyHubReadResult>;
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export function createCliProxyHubAccess(options: CliProxyHubAccessOptions): CliProxyHubAccess {
  const credentials = options.credentialStore;
  const timeoutMs = options.timeoutMs ?? CLIPROXY_HUB_REQUEST_TIMEOUT_MS;
  const getJson = createHubJsonReader(options.fetch ?? globalThis.fetch, timeoutMs);
  const now = options.now ?? (() => new Date());
  const writeSettingsFile = options.writeSettingsFile ?? atomicWritePrivateTextFile;
  const deleteSettingsFile =
    options.deleteSettingsFile ?? ((path: string) => rm(path, { force: true }));

  const readSettings = async (): Promise<{
    settings: CliProxyHubSettings;
    missing: boolean;
  }> => {
    let text: string;
    try {
      text = await readFile(options.settingsPath, "utf8");
    } catch (error) {
      if (isMissingFile(error)) {
        return { settings: DEFAULT_CLIPROXY_HUB_SETTINGS, missing: true };
      }
      throw new Error("The CLIProxyAPI hub settings file could not be read.");
    }
    const parsed = parseCliProxyHubSettingsText(text);
    if (!parsed.ok) {
      throw new Error(`${parsed.error} Fix or remove ${options.settingsPath}, then try again.`);
    }
    return { settings: parsed.settings, missing: false };
  };

  const storedKey = async (url: string): Promise<string | null> => {
    if (!url) return null;
    try {
      const key = cliproxyHubCredentialKey(url);
      return credentials.loadStored
        ? await credentials.loadStored(key)
        : await credentials.load(key);
    } catch {
      throw new Error("The Host credential store could not read the management key.");
    }
  };

  const keyPresent = async (url: string): Promise<boolean> => (await storedKey(url)) !== null;

  const viewFrom = async (settings: CliProxyHubSettings): Promise<CliProxyHubSettingsView> => ({
    enabled: settings.enabled,
    url: settings.url,
    hasManagementKey: settings.url ? await keyPresent(settings.url) : false,
    settingsPath: options.settingsPath,
  });

  const view = async (): Promise<CliProxyHubSettingsView> =>
    viewFrom((await readSettings()).settings);

  const save = async (rawUpdate: CliProxyHubSettingsUpdate): Promise<CliProxyHubSettingsView> =>
    withFileLock(options.settingsPath, async () => {
      const parsedUpdate = cliproxyHubSettingsUpdateSchema.safeParse(rawUpdate);
      if (!parsedUpdate.success) throw new Error("The hub settings update has an invalid shape.");
      const update = parsedUpdate.data;
      const loaded = await readSettings();
      const previous = loaded.settings;
      const normalizedUrl = update.url.trim() ? normalizeCliProxyHubUrl(update.url) : null;
      if (normalizedUrl && !normalizedUrl.ok) throw new Error(normalizedUrl.problem);
      const url = normalizedUrl && normalizedUrl.ok ? normalizedUrl.url : "";

      if (update.managementKey !== undefined && !url) {
        throw new Error("Enter the hub URL before saving a management key.");
      }
      const keyValue =
        update.managementKey === undefined ? undefined : (update.managementKey?.trim() ?? "");
      if (keyValue !== undefined && /[\r\n]/u.test(keyValue)) {
        throw new Error("The management key cannot contain line breaks.");
      }

      const previousKey = previous.url ? cliproxyHubCredentialKey(previous.url) : null;
      const nextKey = url ? cliproxyHubCredentialKey(url) : null;
      const sameOrigin =
        previous.url && url
          ? new URL(previous.url).origin === new URL(url).origin
          : previous.url === url;
      const hadKeyBefore = previous.url ? (await storedKey(previous.url)) !== null : false;
      const willHaveKey = keyValue !== undefined ? Boolean(keyValue) : sameOrigin && hadKeyBefore;
      if (previous.url && !url) throw new Error("Use Remove to clear the configured hub.");

      if (update.enabled && !url) throw new Error("Enter the hub URL before enabling it.");
      if (previous.url && url && !sameOrigin && !keyValue) {
        throw new Error("Enter the management key for the new hub URL.");
      }
      if (update.enabled && !willHaveKey) {
        throw new Error("Enter the hub management key before enabling it.");
      }

      const priorNextValue = nextKey ? await storedKey(url) : null;
      for (const secret of [keyValue, priorNextValue]) {
        if (secret && (url.includes(secret) || url.includes(encodeURIComponent(secret)))) {
          throw new Error("Put the management key in the key field, not in the hub URL.");
        }
      }
      let keyTouched = false;
      try {
        if (keyValue !== undefined && nextKey) {
          keyTouched = true;
          if (keyValue) await credentials.save(nextKey, keyValue);
          else await credentials.delete(nextKey);
        }
        await writeSettingsFile(
          options.settingsPath,
          serializeCliProxyHubSettings({ version: 1, enabled: update.enabled, url }),
        );
      } catch {
        if (keyTouched && nextKey) {
          try {
            if (priorNextValue !== null) await credentials.save(nextKey, priorNextValue);
            else await credentials.delete(nextKey);
          } catch {
            throw new Error(
              "Hub settings could not be saved and the previous management key could not be restored. Re-enter the key before connecting.",
            );
          }
        }
        throw new Error(
          "Hub settings could not be saved. The previous settings and management key were preserved.",
        );
      }
      // The new configuration is committed. Never remove its key if old-origin cleanup fails.
      if (previousKey && previousKey !== nextKey) {
        try {
          await credentials.delete(previousKey);
        } catch {
          throw new Error(
            "The new hub was saved, but the previous origin's key could not be removed from the Host credential store.",
          );
        }
      }
      return viewFrom({ version: 1, enabled: update.enabled, url });
    });

  const remove = async (): Promise<CliProxyHubSettingsView> =>
    withFileLock(options.settingsPath, async () => {
      let url = "";
      try {
        url = (await readSettings()).settings.url;
      } catch {
        // A corrupt file must still be removable. Best effort: recover a URL if it is readable.
        try {
          const raw = JSON.parse(await readFile(options.settingsPath, "utf8")) as { url?: unknown };
          if (typeof raw.url === "string") url = raw.url;
        } catch {
          logger.warn(undefined, "could not read a URL while removing the hub settings");
        }
      }
      const normalized = url ? normalizeCliProxyHubUrl(url) : null;
      const previousValue = normalized?.ok ? await storedKey(normalized.url) : null;
      if (normalized?.ok) {
        try {
          await credentials.delete(cliproxyHubCredentialKey(normalized.url));
        } catch {
          throw new Error(
            "The saved management key could not be removed from the Host credential store.",
          );
        }
      } else if (url) {
        logger.warn(undefined, "removing hub settings with an invalid URL; its key was not found", {
          problem: normalized && !normalized.ok ? normalized.problem : "invalid URL",
        });
      }
      try {
        await deleteSettingsFile(options.settingsPath);
      } catch {
        if (normalized?.ok && previousValue !== null) {
          try {
            await credentials.save(cliproxyHubCredentialKey(normalized.url), previousValue);
          } catch {
            throw new Error(
              "Hub removal failed and the management key could not be restored. Re-enter the key before connecting.",
            );
          }
        }
        throw new Error(
          "Hub settings could not be removed; the saved management key was preserved.",
        );
      }
      return viewFrom(DEFAULT_CLIPROXY_HUB_SETTINGS);
    });

  const accountWindows = async (
    entry: import("@orvlet/shared/cliproxy-hub").CliProxyHubCredentialEntry,
    managementKey: string,
    base: string,
    overallSignal: AbortSignal,
  ): Promise<{
    windows: ProviderRateLimitWindow[];
    observedAt?: string;
    note?: string;
    quotaReadFailed?: boolean;
  }> => {
    const passive = windowsFromCredentialEntry(entry);
    const byName = new Map(passive.windows.map((window) => [window.name, window]));
    let note: string | undefined;
    let quotaReadFailed = false;
    if (entry.quota_plugin_id) {
      const quotaUrl = `${base}/plugins/${encodeURIComponent(entry.quota_plugin_id)}/quota?auth_index=${encodeURIComponent(entry.auth_index)}`;
      try {
        const raw = await getJson(quotaUrl, managementKey, overallSignal);
        const parsed = cliproxyHubQuotaResponseSchema.safeParse(raw);
        if (!parsed.success) throw new Error("The hub's quota answer had an unexpected shape.");
        for (const window of windowsFromHubQuota(parsed.data)) byName.set(window.name, window);
      } catch (error) {
        quotaReadFailed = true;
        note = `The hub did not report this account's quota: ${errorMessage(error)}`;
      }
    }
    if (byName.size === 0 && !note) note = "The hub reported no usage windows for this account.";
    return {
      windows: [...byName.values()],
      ...(quotaReadFailed ? { quotaReadFailed: true } : {}),
      ...(passive.observedAt ? { observedAt: passive.observedAt } : {}),
      ...(note ? { note } : {}),
    };
  };

  const readLimits = async (): Promise<CliProxyHubReadResult> => {
    const overallSignal = AbortSignal.timeout(options.readTimeoutMs ?? CLIPROXY_HUB_READ_TIMEOUT_MS);
    let settings: CliProxyHubSettings;
    try {
      settings = (await readSettings()).settings;
    } catch (error) {
      return { status: "failed", problem: errorMessage(error), configurationUrl: null };
    }
    if (!settings.enabled) return { status: "disabled", configurationUrl: settings.url || null };
    if (!settings.url) return { status: "not-configured", problem: "Enter the hub URL.", configurationUrl: null };
    const normalized = normalizeCliProxyHubUrl(settings.url);
    if (!normalized.ok) return { status: "not-configured", problem: normalized.problem, configurationUrl: null };
    let managementKey: string | null;
    try {
      managementKey = await credentials.load(cliproxyHubCredentialKey(normalized.url));
    } catch {
      return {
        status: "failed",
        problem: "The Host credential store could not read the management key.",
        configurationUrl: normalized.url,
      };
    }
    if (!managementKey) {
      return { status: "not-configured", problem: "Enter the hub management key.", configurationUrl: normalized.url };
    }
    const base = cliproxyHubManagementBase(normalized.url);

    let rawAccounts: unknown;
    try {
      rawAccounts = await getJson(`${base}/credentials`, managementKey, overallSignal);
    } catch (error) {
      const problem = errorMessage(error);
      if (/HTTP 404/u.test(problem)) {
        return {
          status: "failed",
          configurationUrl: normalized.url,
          problem:
            "The hub v8 management API is unavailable (HTTP 404); management may be disabled or unsupported.",
        };
      }
      return { status: "failed", problem, configurationUrl: normalized.url };
    }
    if (
      typeof rawAccounts !== "object" ||
      rawAccounts === null ||
      !Array.isArray((rawAccounts as { files?: unknown }).files)
    ) {
      return {
        status: "failed",
        problem: "The hub's account list was not the v8 management API shape.",
        configurationUrl: normalized.url,
      };
    }
    // Drop credential echoes before projection or construction of any subsequent request URL.
    const redact = (value: unknown): unknown => {
      if (typeof value === "string")
        return value
          .split(managementKey)
          .join("[redacted]")
          .split(encodeURIComponent(managementKey))
          .join("[redacted]");
      if (Array.isArray(value)) return value.map(redact);
      if (value && typeof value === "object")
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)]));
      return value;
    };
    const safeAccounts = redact(rawAccounts) as CliProxyHubCredentialsResponse;
    const files = safeAccounts.files;
    const accounts: CliProxyHubAccount[] = [];
    let incompleteReason: "deadline" | "account-limit" | undefined = files.length > CLIPROXY_HUB_MAX_ACCOUNTS ? "account-limit" : undefined;
    for (const candidate of files.slice(0, CLIPROXY_HUB_MAX_ACCOUNTS)) {
      if (overallSignal.aborted) { incompleteReason = "deadline"; break; }
      const parsed = cliproxyHubCredentialEntrySchema.safeParse(candidate);
      if (!parsed.success) continue;
      const entry = parsed.data;
      if (
        entry.quota_plugin_id &&
        ([".", ".."].includes(entry.quota_plugin_id) ||
          entry.quota_plugin_id.includes("[redacted]"))
      ) {
        entry.quota_plugin_id = undefined;
      }
      const details = await accountWindows(entry, managementKey, base, overallSignal);
      accounts.push({
        authIndex: entry.auth_index,
        name: entry.label?.trim() || entry.name?.trim() || entry.email?.trim() || entry.auth_index,
        provider: entry.provider?.trim() || entry.type?.trim() || "unknown",
        ...(entry.label ? { label: entry.label } : {}),
        ...(entry.email ? { email: entry.email } : {}),
        ...(entry.status ? { status: entry.status } : {}),
        disabled: entry.disabled === true,
        unavailable: entry.unavailable === true,
        ...(entry.quota_plugin_id ? { quotaPluginId: entry.quota_plugin_id } : {}),
        windows: redact(details.windows) as ProviderRateLimitWindow[],
        ...(details.quotaReadFailed ? { quotaReadFailed: true } : {}),
        ...(details.observedAt ? { observedAt: details.observedAt } : {}),
        ...(details.note ? { note: details.note } : {}),
      });
    }
    if (overallSignal.aborted) incompleteReason = "deadline";
    if (files.length > 0 && accounts.length === 0 && !incompleteReason) {
      return { status: "failed", problem: "The hub's account list had no usable account.", configurationUrl: normalized.url };
    }
    return {
      status: "ok",
      snapshot: {
        source: CLIPROXY_HUB_REPORTED_SOURCE,
        hubUrl: normalized.url,
        readAt: now().toISOString(),
        accounts,
        ...(incompleteReason ? { incomplete: { reason: incompleteReason, omittedAccounts: files.length - accounts.length } } : {}),
      },
    };
  };

  return { view, save, remove, readLimits: () => withFileLock(options.settingsPath, readLimits) };
}
