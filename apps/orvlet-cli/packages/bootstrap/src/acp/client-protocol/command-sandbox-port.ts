// The real command sandbox behind `_orvlet/command/*` (specs/client-protocol-extensions.md, row 1801).
// It resolves the workspace's effective sandbox state exactly as the agent's Bash tool does
// (`CommandSandboxSettingsStore.resolve`, managed requirements included) and wraps the command with
// the same `wrapSpawnCommandWithSandbox`. A workspace whose policy is Full access (the product
// default) runs the command unconfined exactly as the agent's `Bash` tool would, under the same
// approval; there is no silent fallback: a sandboxed mode that this system cannot enforce, an
// unreadable settings file or a VM-isolated project refuses the command.
import { homedir, platform as osPlatform } from "node:os";
import { buildExecutionEnv, COMMAND_SANDBOX_ENV, wrapSpawnCommandWithSandbox } from "@orvlet/adapters/exec";
import { CommandSandboxSettingsStore } from "@orvlet/adapters/sandbox";
import type { ExecutionSandboxPolicy } from "@orvlet/contracts";
import { isSandboxedCommandMode } from "@orvlet/shared/command-sandbox";
import { compileDenyReadRules } from "@orvlet/shared/deny-read-rules";
import { AcpError, AcpErrorCode } from "../protocol.js";
import type { CommandSandboxPort } from "./command-sessions.js";
import type { FsSandboxPolicy } from "./filesystem.js";

function unavailable(message: string): AcpError {
  return new AcpError(AcpErrorCode.InternalError, `${message} Nothing was run.`, { reason: "sandbox_unavailable" });
}

export function createCommandSandboxPort(options: {
  env: NodeJS.ProcessEnv;
  store?: CommandSandboxSettingsStore;
}): CommandSandboxPort {
  const store = options.store ?? new CommandSandboxSettingsStore({ env: options.env });
  return {
    env: options.env,
    async prepare({ command, workspaceRoot }) {
      const state = await store.resolve({ workspaceRoot });
      if (state.settingsError) throw unavailable(`The command sandbox settings are unusable (${state.settingsError}).`);
      const mode = state.policy.mode;
      if (state.policy.isolation === "vm")
        throw unavailable("This project runs commands in its isolated VM, which protocol clients cannot use.");
      if (isSandboxedCommandMode(mode) && !state.enforced)
        throw unavailable(`The workspace's sandbox mode is ${mode}, but this system cannot enforce it.`);
      const sandboxed = state.enforced && isSandboxedCommandMode(mode);
      const network = state.policy.network;
      const enforcement: NonNullable<ExecutionSandboxPolicy["enforcement"]> = {
        mode: mode as "read-only" | "workspace-write",
        network,
        workspaceRoot,
        ...(state.projectFolders?.length ? { additionalWorkspaceRoots: state.projectFolders } : {}),
        ...(state.policy.extraWritableRoots?.length ? { extraWritableRoots: state.policy.extraWritableRoots } : {}),
        ...(state.policy.allowUnixSockets?.length || state.policy.denyUnixSockets?.length
          ? { unixSockets: { allow: state.policy.allowUnixSockets ?? [], deny: state.policy.denyUnixSockets ?? [] } }
          : {}),
      };
      const policy: ExecutionSandboxPolicy = {
        enabled: sandboxed,
        ...(sandboxed ? { enforcement } : {}),
        privateStateGuard: state.privateStateGuard !== false,
        ...(state.policy.denyRead?.length
          ? { denyRead: { entries: [...state.policy.denyRead], workspaceRoots: [workspaceRoot, ...(state.projectFolders ?? [])] } }
          : {}),
        ...(state.policy.maskedFiles?.length
          ? { maskedFiles: state.policy.maskedFiles.map((entry) => ({ path: entry.path, ...(entry.spans ? { spans: [...entry.spans] } : {}) })) }
          : {}),
      };
      const wrapped = await wrapSpawnCommandWithSandbox(
        { file: command.file, args: [...command.args], shell: false, cwdDialect: "posix" },
        policy,
        store,
        { platform: osPlatform() },
      ).catch((error: unknown) => {
        throw unavailable(error instanceof Error ? error.message : "The command sandbox could not be prepared.");
      });
      const env = buildExecutionEnv(
        { set: { ...(sandboxed ? { [COMMAND_SANDBOX_ENV]: mode } : {}), ...wrapped.env } },
        { processEnv: options.env },
      );
      return {
        sandboxed,
        setEnv: { ...(sandboxed ? { [COMMAND_SANDBOX_ENV]: mode } : {}), ...wrapped.env },
        file: wrapped.command.file,
        args: wrapped.command.args,
        env,
        mode,
        network,
        ...(wrapped.release ? { release: wrapped.release } : {}),
      };
    },
  };
}

/**
 * The workspace's sandbox rules as they bear on `_orvlet/fs/*`: a Read only policy forbids changing
 * files and deny-read entries forbid reading what they name, the same entries the agent's file tools
 * and commands honour.
 */
export function createFsSandboxPolicy(options: {
  env: NodeJS.ProcessEnv;
  store?: CommandSandboxSettingsStore;
}): (workspaceRoot: string) => Promise<FsSandboxPolicy> {
  const store = options.store ?? new CommandSandboxSettingsStore({ env: options.env });
  return async (workspaceRoot) => {
    const state = await store.resolve({ workspaceRoot });
    if (state.settingsError) return { mode: state.policy.mode, settingsError: state.settingsError };
    const denyRead = state.policy.denyRead?.length
      ? compileDenyReadRules(state.policy.denyRead, { workspaceRoots: [workspaceRoot, ...(state.projectFolders ?? [])], homeDir: homedir() })
      : undefined;
    return { mode: state.policy.mode, ...(denyRead ? { denyRead } : {}) };
  };
}
