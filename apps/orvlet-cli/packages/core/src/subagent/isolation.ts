// Isolated subagents (specs/subagent-isolation.md): a profile with `isolation: clone` runs in its
// own copy-on-write clone of the project, removed when the run ends, and its commands see only the
// environment its profile allows. The clone lives below the agent's storage folder, never in a
// temporary folder, so another subagent's sandboxed commands (which may write temporary folders)
// cannot write it, and the original project is protected explicitly.

import { mkdtemp, readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ExecutionPort, ExecutionRequest } from "@orvlet/contracts";
import type { CommandSandboxState } from "@orvlet/shared/command-sandbox";
import type { ShellEnvironmentPolicy } from "@orvlet/shared/shell-environment";
import { makeCloneGitPrivate } from "@orvlet/shared/command-sandbox-spawn";

const CLONE_TIMEOUT_MS = 300_000;

export interface IsolatedSubagentWorkspace {
  /** The clone the subagent works in. */
  root: string;
  executionPort: ExecutionPort;
  dispose(): Promise<void>;
}

/** Only these profile variables (plus the core ones: PATH, HOME, shell and locale) reach commands. */
export function subagentEnvironmentPolicy(allowlist: readonly string[] | undefined): ShellEnvironmentPolicy {
  return { inherit: "core", ...(allowlist?.length ? { include: [...allowlist] } : {}) };
}

async function runArgv(port: ExecutionPort, file: string, args: string[], cwd: string): Promise<void> {
  const result = await port.run({
    command: { mode: "argv", file, args },
    cwd,
    timeoutMs: CLONE_TIMEOUT_MS,
    outputLimit: { maxInlineBytes: 8_192, maxBufferBytes: 8_192, persistOutput: "none" },
  });
  if (result.exitCode !== 0) {
    throw new Error(`${basename(file)} failed: ${(result.stderr.text || result.stdout.text).trim().slice(0, 300)}`);
  }
}

function withIsolation<T extends { sandbox?: ExecutionRequest["sandbox"]; environmentPolicy?: ShellEnvironmentPolicy }>(
  request: T,
  protectedRoots: readonly string[],
  environment: ShellEnvironmentPolicy,
  privateTemporaryRoot: string,
): T {
  const enforcement = request.sandbox?.enforcement;
  return {
    ...request,
    environmentPolicy: environment,
    ...(request.sandbox && enforcement
      ? {
          sandbox: {
            ...request.sandbox,
            enforcement: {
              ...enforcement,
              privateTemporaryRoot,
              protectedRoots: [...(enforcement.protectedRoots ?? []), ...protectedRoots],
            },
          },
        }
      : {}),
  };
}

export async function prepareIsolatedSubagentWorkspace(input: {
  executionPort: ExecutionPort;
  /** The parent's project folder and identity. */
  workspaceRoot: string;
  workspaceIdentity?: string;
  /** Folder below the agent's storage (not a temporary folder) that holds the clones. */
  storageRoot: string;
  childSessionId: string;
  environment?: readonly string[];
  platform?: NodeJS.Platform;
}): Promise<IsolatedSubagentWorkspace> {
  const base = input.executionPort;
  const parentScope = {
    workspaceRoot: input.workspaceRoot,
    ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
  };
  const parentState = await base.resolveCommandSandbox?.(parentScope);
  if (!parentState || parentState.enforcement === "none") {
    throw new Error("An isolated subagent needs the command sandbox, which this system cannot enforce.");
  }
  const container = join(input.storageRoot, input.childSessionId.replace(/[^A-Za-z0-9_-]/gu, "_"));
  const root = join(container, basename(input.workspaceRoot));
  await runArgv(base, "/bin/mkdir", ["-p", container], input.workspaceRoot);
  // APFS clonefile on macOS; reflink where the Linux file system supports it, a copy otherwise.
  const platform = input.platform ?? process.platform;
  const platformCopyFlag = platform === "darwin" ? "-c" : "--reflink=auto";
  try {
    const args = platform === "darwin" ? ["-c", "-R", "-p", input.workspaceRoot, root] : ["-R", "-p", "--reflink=auto", input.workspaceRoot, root];
    await runArgv(base, "/bin/cp", args, input.workspaceRoot);
  } catch (error) {
    await rm(container, { recursive: true, force: true }).catch(() => undefined);
    throw new Error(
      `The project could not be cloned for an isolated subagent (${error instanceof Error ? error.message : String(error)}).`,
    );
  }

  // A worktree's or submodule's `.git` file points at the original's Git folder, which the sandbox
  // would make writable: the clone gets a private copy, and the original's Git folders stay protected.
  let gitProtectedRoots: string[];
  try {
    ({ protectedRoots: gitProtectedRoots } = await makeCloneGitPrivate({
      originalRoot: input.workspaceRoot,
      cloneRoot: root,
      scratchRoot: container,
      copyTree: (source, target) => runArgv(base, "/bin/cp", [platformCopyFlag, "-R", "-p", source, target].filter(Boolean), input.workspaceRoot),
    }));
  } catch (error) {
    await rm(container, { recursive: true, force: true }).catch(() => undefined);
    throw new Error(
      `The project's Git folder could not be copied for an isolated subagent (${error instanceof Error ? error.message : String(error)}).`,
    );
  }

  // Shared temporary/cache roots could admit a sibling created after a command starts.
  let privateTemporaryRoot: string;
  try {
    privateTemporaryRoot = await mkdtemp(join(container, ".orvlet-tmp-"));
  } catch (error) {
    await rm(container, { recursive: true, force: true }).catch(() => undefined);
    throw new Error(
      `The private temporary folder could not be created for an isolated subagent (${error instanceof Error ? error.message : String(error)}).`,
    );
  }

  const environment = subagentEnvironmentPolicy(input.environment);
  // The parent project's choices (network, automatic approval), always Workspace write in the clone
  // only: no additional project folders or extra writable folders.
  const isolatedState = (state: CommandSandboxState): CommandSandboxState => {
    const { extraWritableRoots: _extra, ...policy } = state.policy;
    const { projectFolders: _folders, ...rest } = state;
    return {
      ...rest,
      policy: { ...policy, mode: "workspace-write", environment },
      source: "task",
      enforced: state.enforcement !== "none",
    };
  };
  // Other subagents' clones next to this one stay protected even where the storage folder is
  // writable (a temporary folder).
  const siblingClones = async () =>
    (await readdir(input.storageRoot).catch(() => [] as string[]))
      .map((name) => join(input.storageRoot, name))
      .filter((path) => path !== container);
  const intercepted = new Set(["run", "start", "runBashWithBackgroundLifecycle", "startTerminal"]);
  const executionPort = new Proxy(base, {
    get(target, property) {
      if (property === "resolveCommandSandbox") {
        return async () => isolatedState(await target.resolveCommandSandbox!(parentScope));
      }
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (typeof property === "string" && intercepted.has(property)) {
        return async (request: ExecutionRequest, ...rest: unknown[]) =>
          (value as (...args: unknown[]) => unknown).call(
            target,
            withIsolation(request, [input.workspaceRoot, ...gitProtectedRoots, ...(await siblingClones())], environment, privateTemporaryRoot),
            ...rest,
          );
      }
      return (value as (...args: unknown[]) => unknown).bind(target);
    },
  });

  return {
    root,
    executionPort,
    // Removed directly, so it also works while the app shuts down its execution port.
    dispose: () => rm(container, { recursive: true, force: true }).catch(() => undefined),
  };
}
