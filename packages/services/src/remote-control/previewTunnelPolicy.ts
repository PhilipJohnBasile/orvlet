/**
 * File-backed and fail-closed policy evaluation for the server-side loopback preview tunnel
 * (specs/preview-loopback-tunnel.md, specs/managed-policy.md).
 */
import { watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import {
  allowsPreviewTunnel,
  type PreviewTunnelPolicyDecision,
} from "@orvlet/shared/preview-tunnel";
import { analyzeManagedSettings, applyableManagedSettings } from "@orvlet/shared/managed-policy";
import {
  managedProfilePath,
  managedRequirementsFilePaths,
  managedSettingsCandidatePaths,
  readManagedPolicySources,
  type ManagedPolicyReadOptions,
} from "@orvlet/shared/managed-policy-node";
import { loadAdministratorRequirements } from "@orvlet/shared/managed-requirements-node";

export interface PreviewTunnelPolicySource {
  /** Evaluates effective setting + managed policy; errors must fail closed. */
  evaluate(): Promise<PreviewTunnelPolicyDecision>;
  /** Subscribes to live setting or managed-policy changes; returns an unsubscribe function. */
  subscribe?(listener: () => void): () => void;
  /** Optional hook to manually nudge subscribers (e.g., after an in-process settings write). */
  notifyChanged?(): void;
  /** Stops any underlying filesystem watchers. */
  dispose?(): void;
}

/** Fail-closed default policy used whenever no explicit policy source is wired. */
export function createDisabledPreviewTunnelPolicySource(): PreviewTunnelPolicySource {
  return {
    evaluate: async () => ({ allowed: false, reason: "setting-off" }),
  };
}

/**
 * File-backed policy source reading Orvlet's `setting.json`, `managed-settings.json`,
 * `managed-requirements.json`, and macOS device profile with fail-closed semantics and live watching.
 */
export function createFileBackedPreviewTunnelPolicySource(options: {
  settingsFilePath: string;
  policyReadOptions?: ManagedPolicyReadOptions;
  logger?: { warn: (...args: unknown[]) => void };
}): PreviewTunnelPolicySource {
  const listeners = new Set<() => void>();
  const watchers: FSWatcher[] = [];
  let watchStarted = false;
  let disposed = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const notifyAll = () => {
    if (disposed) return;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Individual listener errors must never prevent kill-switch propagation.
      }
    }
  };

  const scheduleNotify = () => {
    if (disposed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      notifyAll();
    }, 25);
    debounceTimer.unref?.();
  };

  const ensureWatching = () => {
    if (watchStarted || disposed) return;
    watchStarted = true;
    const readOpts = options.policyReadOptions ?? {};
    const env = readOpts.env ?? process.env;
    const platform = readOpts.platform ?? process.platform;
    const packaged = readOpts.packaged;
    const targets = new Map<string, Set<string>>();
    const addTarget = (filePath: string | undefined) => {
      if (!filePath) return;
      const dir = dirname(filePath);
      const name = basename(filePath);
      const existing = targets.get(dir) ?? new Set<string>();
      existing.add(name);
      targets.set(dir, existing);
    };
    addTarget(options.settingsFilePath);
    for (const candidate of managedSettingsCandidatePaths(env, platform, packaged)) addTarget(candidate);
    for (const candidate of managedRequirementsFilePaths(env, platform, packaged)) addTarget(candidate);
    addTarget(managedProfilePath(env, platform, packaged));

    for (const [dir, fileNames] of targets) {
      try {
        const watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
          if (!filename || fileNames.has(String(filename))) {
            scheduleNotify();
          }
        });
        watcher.on("error", () => {
          // A watched parent directory may disappear; next evaluation still re-reads from disk.
        });
        watcher.unref?.();
        watchers.push(watcher);
      } catch {
        // Parent directory does not exist on this machine (e.g., /etc/orvlet on macOS); safe to skip.
      }
    }
  };

  const evaluate = async (): Promise<PreviewTunnelPolicyDecision> => {
    const readOpts = options.policyReadOptions ?? {};
    let managedRequirementsError: string | null = null;
    let managedRequirements = null;
    let managedPolicyError: string | null = null;
    let managedPolicySettings: { enablePreviewTunnel?: boolean } | null = null;
    let managedDefaultEnable: boolean | undefined;

    try {
      const [sources, adminReqs] = await Promise.all([
        readManagedPolicySources(readOpts),
        loadAdministratorRequirements({
          ...(readOpts.env ? { env: readOpts.env } : {}),
          ...(readOpts.platform ? { platform: readOpts.platform } : {}),
        }),
      ]);
      managedRequirements = adminReqs.requirements;
      if (adminReqs.error) managedRequirementsError = adminReqs.error;

      if (sources.kind === "refused") {
        managedPolicyError = sources.refusal ?? "Managed policy sources conflict.";
      } else if (sources.settings) {
        if (sources.settings.text === undefined) {
          managedPolicyError = sources.settings.error ?? "Managed settings file could not be read.";
        } else {
          try {
            const parsed = JSON.parse(sources.settings.text) as unknown;
            const analysis = analyzeManagedSettings(parsed);
            if (!analysis.usable || analysis.voidsFile) {
              managedPolicyError = "Managed settings file is invalid.";
            } else {
              const applied = applyableManagedSettings(analysis);
              managedPolicySettings = applied.policy as { enablePreviewTunnel?: boolean };
              if (typeof applied.defaults.enablePreviewTunnel === "boolean") {
                managedDefaultEnable = applied.defaults.enablePreviewTunnel;
              }
            }
          } catch {
            managedPolicyError = "Managed settings file is not valid JSON.";
          }
        }
      }
    } catch {
      return { allowed: false, reason: "policy-unreadable" };
    }

    let settings: { enablePreviewTunnel?: boolean } | null = null;
    let settingsUnreadable = false;
    try {
      const raw = await readFile(options.settingsFilePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        settingsUnreadable = true;
      } else {
        const record = parsed as Record<string, unknown>;
        if (record.enablePreviewTunnel !== undefined && typeof record.enablePreviewTunnel !== "boolean") {
          settingsUnreadable = true;
        } else {
          const userChosen = typeof record.enablePreviewTunnel === "boolean";
          const effective =
            typeof managedPolicySettings?.enablePreviewTunnel === "boolean"
              ? managedPolicySettings.enablePreviewTunnel
              : userChosen
                ? (record.enablePreviewTunnel as boolean)
                : (managedDefaultEnable ?? false);
          settings = { enablePreviewTunnel: effective };
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        const effective =
          typeof managedPolicySettings?.enablePreviewTunnel === "boolean"
            ? managedPolicySettings.enablePreviewTunnel
            : (managedDefaultEnable ?? false);
        settings = { enablePreviewTunnel: effective };
      } else {
        settingsUnreadable = true;
      }
    }

    return allowsPreviewTunnel({
      settings,
      settingsUnreadable,
      managedPolicySettings,
      managedPolicyError,
      managedRequirements,
      managedRequirementsError,
    });
  };

  return {
    evaluate,
    subscribe(listener) {
      listeners.add(listener);
      ensureWatching();
      return () => {
        listeners.delete(listener);
      };
    },
    notifyChanged() {
      notifyAll();
    },
    dispose() {
      disposed = true;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors.
        }
      }
      watchers.length = 0;
      listeners.clear();
    },
  };
}
