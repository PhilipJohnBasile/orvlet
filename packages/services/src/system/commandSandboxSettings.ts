// Host side of the command sandbox settings (specs/command-sandbox.md): reads and writes the
// user-level file that the agent runtime on this machine enforces. Asynchronous I/O only.

import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import {
  COMMAND_SANDBOX_SETTINGS_PATH_SEGMENTS,
  EMPTY_COMMAND_SANDBOX_SETTINGS,
  commandSandboxProjectKey,
  resolvePrivateStateGuard,
  withPrivateStateGuardOptOut,
  commandSandboxSettingsRequestSchema,
  commandSandboxSettingsUpdateSchema,
  parseCommandSandboxSettingsText,
  resolveCommandSandboxPolicy,
  serializeCommandSandboxSettings,
  withCommandSandboxDefaultPolicy,
  withCommandSandboxProjectPolicy,
  withPermissionProfile,
  type CommandSandboxEnforcement,
  type CommandSandboxMode,
  type CommandSandboxNetwork,
  type CommandSandboxSettings,
  type CommandSandboxSettingsRequest,
  type CommandSandboxSettingsUpdate,
  type CommandSandboxSettingsView,
} from "@orvlet/shared/command-sandbox";
import {
  applyManagedSandboxRequirements,
  isSandboxModeAllowed,
  isSandboxNetworkAllowed,
} from "@orvlet/shared/managed-requirements";
import { loadAdministratorRequirements, loadManagedRequirements } from "@orvlet/shared/managed-requirements-node";
import { resolveCommandSandboxCandidateKeys } from "@orvlet/shared/command-sandbox-spawn";
import { atomicWriteText } from "../fs/atomicFileUtils.js";

export interface CommandSandboxSettingsOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Test seam: absolute settings file path. */
  settingsPath?: string;
}

function resolveSettingsPath(options: CommandSandboxSettingsOptions): string {
  if (options.settingsPath) return options.settingsPath;
  const env = options.env ?? process.env;
  const home = env.HOME?.trim() || homedir();
  return join(home, ...COMMAND_SANDBOX_SETTINGS_PATH_SEGMENTS);
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function detectEnforcement(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<CommandSandboxEnforcement> {
  if (platform === "darwin") {
    return (await isExecutable("/usr/bin/sandbox-exec")) ? "seatbelt" : "none";
  }
  if (platform === "linux") {
    for (const dir of (env.PATH ?? "").split(delimiter)) {
      if (dir && isAbsolute(dir) && (await isExecutable(join(dir, "bwrap")))) return "bubblewrap";
    }
  }
  return "none";
}

async function readSettings(
  filePath: string,
): Promise<{ settings: CommandSandboxSettings; error?: string }> {
  let text: string | undefined;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { settings: EMPTY_COMMAND_SANDBOX_SETTINGS };
    }
    return {
      settings: EMPTY_COMMAND_SANDBOX_SETTINGS,
      error: `The command sandbox settings file could not be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  const parsed = parseCommandSandboxSettingsText(text);
  return parsed.ok
    ? { settings: parsed.settings }
    : { settings: EMPTY_COMMAND_SANDBOX_SETTINGS, error: parsed.error };
}

export function createCommandSandboxSettingsAccess(options: CommandSandboxSettingsOptions = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const filePath = resolveSettingsPath(options);
  let enforcement: Promise<CommandSandboxEnforcement> | undefined;
  let writeQueue: Promise<unknown> = Promise.resolve();

  async function view(request: CommandSandboxSettingsRequest): Promise<CommandSandboxSettingsView> {
    const [loaded, detected, managed] = await Promise.all([
      readSettings(filePath),
      (enforcement ??= detectEnforcement(platform, env)),
      loadManagedRequirements({ env, platform }),
    ]);
    const projectKey = commandSandboxProjectKey(request);
    const candidateKeys = loaded.error
      ? []
      : await resolveCommandSandboxCandidateKeys(request, loaded.settings);
    const resolved = loaded.error
      ? resolveCommandSandboxPolicy(undefined, [])
      : resolveCommandSandboxPolicy(loaded.settings, candidateKeys);
    return {
      filePath,
      settings: loaded.settings,
      ...(loaded.error ? { error: loaded.error } : {}),
      platform,
      enforcement: detected,
      effective: {
        ...resolved,
        policy: applyManagedSandboxRequirements(managed.requirements, resolved.policy),
      },
      ...(projectKey ? { projectKey } : {}),
      privateStateGuard: resolvePrivateStateGuard(loaded.error ? undefined : loaded.settings, candidateKeys),
      managedRequirements: managed.requirements,
      ...(managed.error ? { managedRequirementsError: managed.error } : {}),
    };
  }

  /**
   * Refuses a policy the administrator's requirements do not allow (specs/managed-policy.md). The
   * restricted profile never rewrites or refuses the user's own settings: it narrows what applies
   * while it is on, and the saved choice applies again when it is turned off
   * (specs/restricted-profile.md).
   */
  async function assertPolicyAllowed(policy: { mode: CommandSandboxMode; network: CommandSandboxNetwork }) {
    const { requirements } = await loadAdministratorRequirements({ env, platform });
    if (!isSandboxModeAllowed(requirements, policy.mode)) {
      throw new Error(`Your administrator doesn't allow the sandbox mode “${policy.mode}” on this computer.`);
    }
    if (!isSandboxNetworkAllowed(requirements, policy.network)) {
      throw new Error(`Your administrator doesn't allow network “${policy.network}” for sandboxed commands on this computer.`);
    }
  }

  return {
    async get(request: unknown = {}): Promise<CommandSandboxSettingsView> {
      return view(commandSandboxSettingsRequestSchema.parse(request ?? {}));
    },

    async set(update: unknown): Promise<CommandSandboxSettingsView> {
      const parsed: CommandSandboxSettingsUpdate = commandSandboxSettingsUpdateSchema.parse(update);
      const run = async (): Promise<CommandSandboxSettingsView> => {
        const loaded = await readSettings(filePath);
        if (loaded.error) {
          // Never replace a file the user can no longer read back; they fix or remove it first.
          throw new Error(`${loaded.error} Fix or remove ${filePath}, then try again.`);
        }
        let next: CommandSandboxSettings;
        let request: CommandSandboxSettingsRequest = {};
        if (parsed.scope === "profile") {
          if (parsed.profile) await assertPolicyAllowed(parsed.profile);
        } else if (parsed.scope !== "privateStateGuard" && parsed.policy) {
          await assertPolicyAllowed(parsed.policy);
        }
        if (parsed.scope === "privateStateGuard") {
          const key = commandSandboxProjectKey(parsed);
          if (!key) throw new Error("A project path or identity is required.");
          next = withPrivateStateGuardOptOut(loaded.settings, key, parsed.optOut);
          request = {
            ...(parsed.workspacePath ? { workspacePath: parsed.workspacePath } : {}),
            ...(parsed.workspaceIdentity ? { workspaceIdentity: parsed.workspaceIdentity } : {}),
          };
        } else if (parsed.scope === "default") {
          next = withCommandSandboxDefaultPolicy(loaded.settings, parsed.policy);
        } else if (parsed.scope === "profile") {
          // User permission profiles (specs/permission-profiles.md); built-in ids are refused by
          // the schema, so a built-in profile can never be replaced or deleted.
          next = withPermissionProfile(loaded.settings, parsed.id, parsed.profile);
        } else {
          const key = commandSandboxProjectKey(parsed);
          if (!key) throw new Error("A project path or identity is required.");
          next = withCommandSandboxProjectPolicy(loaded.settings, key, parsed.policy);
          request = {
            ...(parsed.workspacePath ? { workspacePath: parsed.workspacePath } : {}),
            ...(parsed.workspaceIdentity ? { workspaceIdentity: parsed.workspaceIdentity } : {}),
          };
        }
        await atomicWriteText(filePath, serializeCommandSandboxSettings(next));
        return view(request);
      };
      const result = writeQueue.then(run, run);
      writeQueue = result.catch(() => undefined);
      return result;
    },
  };
}
