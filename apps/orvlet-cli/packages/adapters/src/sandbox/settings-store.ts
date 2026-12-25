// Reads the user-level command sandbox settings file and resolves the effective state for a
// workspace (specs/command-sandbox.md). Asynchronous; re-reads only when the file's modification
// time or size changes, so a change applies to the next command without a restart.

import { access, readFile, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import {
  COMMAND_SANDBOX_SETTINGS_PATH_SEGMENTS,
  EMPTY_COMMAND_SANDBOX_SETTINGS,
  isSandboxedCommandMode,
  parseCommandSandboxSettingsText,
  resolveCommandSandboxPolicy,
  resolvePrivateStateGuard,
  type CommandSandboxEnforcement,
  type CommandSandboxPolicy,
  type CommandSandboxScope,
  type CommandSandboxSettings,
  type CommandSandboxState,
} from "@orvlet/shared/command-sandbox";
import {
  DEFAULT_SHELL_ENVIRONMENT_POLICY,
  type ShellEnvironmentPolicy,
} from "@orvlet/shared/shell-environment";
import {
  applyManagedSandboxRequirements,
  type ManagedRequirementsState,
} from "@orvlet/shared/managed-requirements";
import { loadManagedRequirements } from "@orvlet/shared/managed-requirements-node";
import { resolveCommandSandboxCandidateKeys } from "@orvlet/shared/command-sandbox-spawn";
import { SANDBOX_EXEC_PATH } from "./seatbelt-profile.js";

export function defaultCommandSandboxSettingsPath(home: string = homedir()): string {
  return join(home, ...COMMAND_SANDBOX_SETTINGS_PATH_SEGMENTS);
}

interface LoadedSettings {
  key: string;
  settings: CommandSandboxSettings;
  error?: string;
}

export interface CommandSandboxSettingsStoreOptions {
  settingsPath?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Test seam: overrides platform capability detection. */
  enforcement?: CommandSandboxEnforcement;
  /** The administrator's requirements (specs/managed-policy.md); read on every resolve by default. */
  managedRequirements?: () => Promise<ManagedRequirementsState>;
}

export class CommandSandboxSettingsStore {
  private readonly settingsPath: string;

  private readonly platform: NodeJS.Platform;

  private readonly env: NodeJS.ProcessEnv;

  private loaded?: LoadedSettings;

  private enforcementPromise?: Promise<CommandSandboxEnforcement>;

  private bubblewrapPath?: string;

  private readonly managedRequirements: () => Promise<ManagedRequirementsState>;

  constructor(options: CommandSandboxSettingsStoreOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    const home = this.env.HOME?.trim() || homedir();
    this.settingsPath = options.settingsPath ?? defaultCommandSandboxSettingsPath(home);
    if (options.enforcement) this.enforcementPromise = Promise.resolve(options.enforcement);
    this.managedRequirements =
      options.managedRequirements ?? (() => loadManagedRequirements({ env: this.env }));
  }

  get path(): string {
    return this.settingsPath;
  }

  /** Absolute path of bwrap once detection found it (Linux). */
  async getBubblewrapPath(): Promise<string | undefined> {
    await this.detectEnforcement();
    return this.bubblewrapPath;
  }

  async detectEnforcement(): Promise<CommandSandboxEnforcement> {
    this.enforcementPromise ??= this.probeEnforcement();
    return this.enforcementPromise;
  }

  async resolve(scope: CommandSandboxScope): Promise<CommandSandboxState> {
    const state = await this.resolveUnmanaged(scope);
    // Managed requirements (specs/managed-policy.md): a disallowed mode or network setting becomes
    // the least permissive allowed one, whatever the task, project or default chose.
    const { requirements } = await this.managedRequirements();
    const policy = applyManagedSandboxRequirements(requirements, state.policy);
    const managedLimits =
      requirements?.allowedSandboxModes || requirements?.allowedSandboxNetwork
        ? {
            ...(requirements.allowedSandboxModes ? { modes: requirements.allowedSandboxModes } : {}),
            ...(requirements.allowedSandboxNetwork ? { network: requirements.allowedSandboxNetwork } : {}),
            ...(requirements.appliedRestrictedProfile ? { restrictedProfile: true as const } : {}),
          }
        : undefined;
    if (policy === state.policy) return managedLimits ? { ...state, managedLimits } : state;
    return {
      ...state,
      policy,
      // The administrator's floor applies even when the user's settings file is invalid.
      enforced: isSandboxedCommandMode(policy.mode) && state.enforcement !== "none",
      managed: true,
      ...(managedLimits ? { managedLimits } : {}),
    };
  }

  private async resolveUnmanaged(scope: CommandSandboxScope): Promise<CommandSandboxState> {
    const [loaded, enforcement] = await Promise.all([this.load(), this.detectEnforcement()]);
    const candidateKeys = await resolveCommandSandboxCandidateKeys(scope, loaded.settings);
    const resolved = loaded.error
      ? resolveCommandSandboxPolicy(undefined, [])
      : resolveCommandSandboxPolicy(loaded.settings, candidateKeys);
    const privateStateGuard = resolvePrivateStateGuard(loaded.error ? undefined : loaded.settings, candidateKeys);
    if (scope.taskPolicy) {
      // A task's permission profile (specs/permission-profiles.md) replaces the project's sandbox
      // fields; the project's environment policy still applies. The snapshot is the task's own
      // confirmed choice, so an unusable settings file does not remove it.
      const policy: CommandSandboxPolicy = {
        ...scope.taskPolicy,
        ...(resolved.policy.environment ? { environment: resolved.policy.environment } : {}),
        // VM isolation is the project's execution location, not a profile field
        // (specs/isolated-vm-workspace-v153-row-736.md): a profile never moves commands to the Mac.
        ...(resolved.policy.isolation ? { isolation: resolved.policy.isolation } : {}),
      };
      if (!resolved.policy.environment) delete policy.environment;
      if (!resolved.policy.isolation) delete policy.isolation;
      // Approval controls stay the project's (specs/approval-controls.md); deny-read entries of the
      // project and the profile both apply, so a profile never lifts a project's deny-read rule.
      const denyRead = [...new Set([...(resolved.policy.denyRead ?? []), ...(scope.taskPolicy.denyRead ?? [])])];
      if (denyRead.length > 0) policy.denyRead = denyRead;
      else delete policy.denyRead;
      for (const key of ["outsideReads", "outsideWrites", "deletions", "autoReject", "allowUnixSockets", "denyUnixSockets", "maskedFiles", "memoryLimitMb", "reapIdleShells"] as const) {
        if (resolved.policy[key] !== undefined) (policy as Record<string, unknown>)[key] = resolved.policy[key];
        else delete policy[key];
      }
      return {
        policy,
        source: "task",
        ...(resolved.projectKey ? { projectKey: resolved.projectKey } : {}),
        enforcement,
        enforced: isSandboxedCommandMode(policy.mode) && enforcement !== "none",
        privateStateGuard,
      };
    }
    const enforced =
      !loaded.error && isSandboxedCommandMode(resolved.policy.mode) && enforcement !== "none";
    return {
      policy: resolved.policy,
      source: resolved.source,
      ...(resolved.projectKey ? { projectKey: resolved.projectKey } : {}),
      enforcement,
      enforced,
      privateStateGuard,
      ...(loaded.error ? { settingsError: loaded.error } : {}),
    };
  }

  /**
   * The settings file as the agent reads it (specs/permission-profiles.md): the Host-independent
   * source of the user's permission profiles and the project policy a profile is compared with.
   */
  /** Changes whenever the settings file changes (for caches derived from it). */
  async settingsStamp(): Promise<string> {
    const info = await stat(this.settingsPath).catch(() => undefined);
    return info ? `${info.mtimeMs}:${info.size}:${info.ino}` : "missing";
  }

  async readSettings(): Promise<{ settings: CommandSandboxSettings; error?: string }> {
    const loaded = await this.load();
    return loaded.error ? { settings: loaded.settings, error: loaded.error } : { settings: loaded.settings };
  }

  /**
   * The shell environment policy for a workspace (specs/shell-environment-policy.md). An unusable
   * file yields the default policy (secret-looking variables stripped), never "inherit everything".
   */
  async resolveEnvironmentPolicy(scope: CommandSandboxScope): Promise<ShellEnvironmentPolicy> {
    const loaded = await this.load();
    if (loaded.error) return DEFAULT_SHELL_ENVIRONMENT_POLICY;
    const candidateKeys = await resolveCommandSandboxCandidateKeys(scope, loaded.settings);
    return (
      resolveCommandSandboxPolicy(loaded.settings, candidateKeys).policy.environment ??
      DEFAULT_SHELL_ENVIRONMENT_POLICY
    );
  }

  private async load(): Promise<LoadedSettings> {
    const info = await stat(this.settingsPath).catch(() => undefined);
    if (!info) {
      this.loaded = { key: "missing", settings: EMPTY_COMMAND_SANDBOX_SETTINGS };
      return this.loaded;
    }
    const key = `${info.mtimeMs}:${info.size}:${info.ino}`;
    if (this.loaded?.key === key) return this.loaded;
    const text = await readFile(this.settingsPath, "utf8").catch((error: unknown) => {
      return new Error(error instanceof Error ? error.message : String(error));
    });
    if (text instanceof Error) {
      this.loaded = {
        key,
        settings: EMPTY_COMMAND_SANDBOX_SETTINGS,
        error: `The command sandbox settings file could not be read: ${text.message}`,
      };
      return this.loaded;
    }
    const parsed = parseCommandSandboxSettingsText(text);
    this.loaded = parsed.ok
      ? { key, settings: parsed.settings }
      : { key, settings: EMPTY_COMMAND_SANDBOX_SETTINGS, error: parsed.error };
    return this.loaded;
  }

  private async probeEnforcement(): Promise<CommandSandboxEnforcement> {
    if (this.platform === "darwin") {
      return (await isExecutable(SANDBOX_EXEC_PATH)) ? "seatbelt" : "none";
    }
    if (this.platform === "linux") {
      const found = await findOnPath("bwrap", this.env.PATH ?? "");
      if (found) {
        this.bubblewrapPath = found;
        return "bubblewrap";
      }
    }
    return "none";
  }
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findOnPath(name: string, pathValue: string): Promise<string | undefined> {
  for (const dir of pathValue.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    if (await isExecutable(candidate)) return candidate;
  }
  return undefined;
}
