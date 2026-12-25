// Rules the Run and Debug workbench applies before it runs anything (specs/debug-workbench.md,
// "Security"): folder trust, local folders only, confinement to the workspace, the environment of
// child processes, and the check before a process is signalled for attach.
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import type { DebugWorkspace } from "@orvlet/shared/debug-workbench";
import { applyShellEnvironmentSet, filterInheritedEnvironment, type ShellEnvironmentPolicy } from "@orvlet/shared/shell-environment";
import { createCommandSandboxSettingsAccess } from "../system/commandSandboxSettings.js";

export const TRUST_REQUIRED_MESSAGE = "Trust this folder to run and debug its code.";
export const LOCAL_ONLY_MESSAGE = "Run and Debug is available for local workspaces.";

/** Folder trust gate (the Host passes `isAutomationAllowed`); without one nothing may run. */
export type WorkbenchTrustCheck = (workspace: DebugWorkspace) => Promise<boolean>;
/** The environment of the workbench's child processes for one workspace. */
export type WorkbenchEnvironmentProvider = (workspace: DebugWorkspace) => Promise<NodeJS.ProcessEnv>;

const DROPPED_NAMES = new Set(["NODE_OPTIONS", "NODE_TEST_CONTEXT", "NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE", "NODE_UNIQUE_ID"]);
const DROPPED_PREFIXES = ["ORVLET_", "ELECTRON_", "TSX_"];

/** The shell environment policy applied to the Host's environment, minus Host-internal variables. */
export function workbenchEnvironment(base: NodeJS.ProcessEnv, policy: ShellEnvironmentPolicy | undefined): NodeJS.ProcessEnv {
  const env: Record<string, string> = filterInheritedEnvironment(base, policy).env;
  applyShellEnvironmentSet(env, policy);
  for (const name of Object.keys(env)) {
    if (DROPPED_NAMES.has(name) || DROPPED_PREFIXES.some((prefix) => name.toUpperCase().startsWith(prefix))) delete env[name];
  }
  return env;
}

/** The project's shell environment policy (the agent's command policy), applied to `base`. */
export function defaultWorkbenchEnvironment(base: NodeJS.ProcessEnv = process.env): WorkbenchEnvironmentProvider {
  return async (workspace) => {
    let policy: ShellEnvironmentPolicy | undefined;
    try {
      const view = await createCommandSandboxSettingsAccess().get(workspace);
      policy = view.error ? undefined : view.effective.policy.environment;
    } catch {
      policy = undefined;
    }
    return workbenchEnvironment(base, policy);
  };
}

/** A path alone never stands in for a remote workspace (AGENTS.md). */
export function isLocalWorkspace(workspace: DebugWorkspace): boolean {
  const identity = workspace.workspaceIdentity?.trim();
  if (!identity || identity === workspace.workspacePath) return true;
  return !isRemoteWorkspaceIdentity(identity) && isAbsolute(identity);
}

/** Refuses remote or untrusted workspaces before anything runs. */
export async function assertMayRun(workspace: DebugWorkspace, isTrusted: WorkbenchTrustCheck | undefined): Promise<void> {
  if (!isLocalWorkspace(workspace)) throw new Error(LOCAL_ONLY_MESSAGE);
  const trusted = isTrusted ? await isTrusted(workspace).catch(() => false) : false;
  if (!trusted) throw new Error(TRUST_REQUIRED_MESSAGE);
}

function inside(root: string, path: string): boolean {
  const relation = relative(root, path);
  return relation === "" || (!relation.startsWith("..") && !isAbsolute(relation));
}

/**
 * `path` resolved against the workspace; it must exist and be inside the workspace after symbolic
 * links are resolved. Returns the workspace spelling of the path.
 */
export async function resolveInsideWorkspace(workspacePath: string, path: string, what: string): Promise<string> {
  const candidate = resolve(workspacePath, path);
  let realRoot: string;
  let realCandidate: string;
  try {
    realRoot = await realpath(workspacePath);
    realCandidate = await realpath(candidate);
  } catch {
    throw new Error(`The ${what} ${path} was not found in this workspace.`);
  }
  if (!inside(realRoot, realCandidate)) throw new Error(`The ${what} must be inside this workspace.`);
  return candidate;
}

/** `ps` facts about a process: its owner and executable. */
export type ProcessInspector = (pid: number) => Promise<{ uid: number; executable: string } | null>;

export const inspectProcess: ProcessInspector = (pid) =>
  new Promise((done) => {
    execFile("/bin/ps", ["-o", "uid=,comm=", "-p", String(pid)], { timeout: 3_000, windowsHide: true }, (error, stdout) => {
      if (error) {
        done(null);
        return;
      }
      const match = /^\s*(\d+)\s+(.+?)\s*$/u.exec(String(stdout).trim());
      done(match ? { uid: Number(match[1]), executable: match[2]! } : null);
    });
  });

/** A process the Node attach may signal: the user's own, running a `node` executable. */
export async function assertAttachableNodeProcess(pid: number, inspect: ProcessInspector = inspectProcess): Promise<void> {
  const info = await inspect(pid);
  if (!info) throw new Error(`No process ${pid} was found.`);
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && info.uid !== uid) throw new Error(`Process ${pid} belongs to another user; it was not signalled.`);
  if (!/^node(?:\d+(?:\.\d+)*)?$/u.test(basename(info.executable))) {
    throw new Error(`Process ${pid} is not a Node.js program (${basename(info.executable)}); it was not signalled.`);
  }
}
