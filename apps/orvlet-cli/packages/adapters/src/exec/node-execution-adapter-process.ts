import type { ChildProcess, StdioOptions } from "node:child_process";
import { applyBashSourcesToExecutionRequest } from "./bash-startup-script.js";
import { createCwdCapturePlan } from "./cwd-capture.js";
import {
  applyResolvedShellCommand,
  buildExecutionEnv,
  resolveExecutionCommand,
  setResolvedShellLoginMode,
  type ResolvedSpawnCommand,
} from "./execution-command.js";
import { NodeExecutionAdapterResults } from "./node-execution-adapter-results.js";
import { userConfiguredShellSelection } from "./bash-shell-provider.js";
import { wrapSpawnCommandWithSandbox } from "./command-sandbox-spawn.js";
import { isolatedVmEnforcement, prepareIsolatedVmSpawn } from "./isolated-vm-spawn.js";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import { createExecutionOutputStreamDecoder } from "./outputEncoding.js";
import type { OutputCollector } from "./output-collector.js";
import {
  BASH_SIGTERM_TO_SIGKILL_MS,
  signalPosixProcessTree,
  terminateGenericPosixProcessGroup,
} from "./process-tree.js";
import {
  revalidateShellInitSnapshotForExecution,
  supportsShellInitSnapshot,
} from "./shell-init-snapshot.js";
import {
  IO_DRAIN_TIMEOUT_MS,
  resolveDefaultOutputRootDir,
  sanitizePathSegment,
  waitForPromise,
} from "./execution-utils.js";
import type {
  InternalExecutionRunOptions,
  PreparedChildSpawn,
} from "./execution-adapter-types.js";
import type { ExecutionRequest, ExecutionRunOptions, ExecutionSandboxEnforcement } from "@orvlet/contracts";

function withSanitizedShellPrelude(command: string, enabled: boolean): string {
  // `exec` with only redirections applies them to the current shell, so everything the command
  // starts inherits the merged descriptor. Shell startup and sandbox stderr still use the separate
  // pipe, which the adapter also reads through the same masker.
  return enabled ? `exec 2>&1\n${command}` : command;
}

function withSanitizedStderrPrelude(
  command: ResolvedSpawnCommand,
  enabled: boolean,
): ResolvedSpawnCommand {
  if (!enabled) return command;
  if (command.shell === false && command.args[0] === "-c") {
    const last = command.args.length - 1;
    return {
      ...command,
      args: [...command.args.slice(0, last), withSanitizedShellPrelude(command.args[last] ?? "", true)],
    };
  }
  if (command.args.length === 0) {
    return { ...command, file: withSanitizedShellPrelude(command.file, true) };
  }
  return command;
}

export class NodeExecutionAdapterProcess extends NodeExecutionAdapterResults {
  protected async prepareChildSpawn(
    originalRequest: ExecutionRequest,
    runOptions: ExecutionRunOptions = {},
  ): Promise<PreparedChildSpawn> {
    // VM isolation (specs/isolated-vm-workspace-v153-row-736.md): the command runs in the guest, so
    // none of the host shell wrappers (startup snapshot, cwd capture, Seatbelt) apply.
    const vmEnforcement = isolatedVmEnforcement(originalRequest.sandbox);
    if (vmEnforcement) return this.prepareIsolatedVmChildSpawn(originalRequest, vmEnforcement, runOptions);
    const request = await this.applyUserSelectedShell(originalRequest);
    const env = buildExecutionEnv(request.env, {
      network: this.options.network,
      platform: this.platform,
      processEnv: this.processEnv,
      environmentPolicy: request.environmentPolicy ?? (await this.resolveEnvironmentPolicy()),
    });
    const resolvedCommand = resolveExecutionCommand(request.command, {
      cwd: request.cwd,
      env,
      platform: this.platform,
    });
    const rootDir =
      this.options.outputRootDir ?? resolveDefaultOutputRootDir(this.options.processEnv);
    const sessionId = sanitizePathSegment(String(request.trace?.sessionId ?? "unknown-session"));
    const snapshotEnv = resolvedCommand.envOverlay
      ? { ...env, ...resolvedCommand.envOverlay }
      : env;
    const shellInitSnapshot =
      request.command.mode === "shell" &&
      request.command.shellProfile === "posix-bash" &&
      resolvedCommand.shell === false &&
      supportsShellInitSnapshot(resolvedCommand.cwdDialect)
        ? await revalidateShellInitSnapshotForExecution(
            await this.shellInitSnapshots.getOrCreate({
              env: snapshotEnv,
              rootDir,
              shellDialect: resolvedCommand.cwdDialect,
              shellPath: resolvedCommand.file,
            }),
          )
        : undefined;
    const useLoginShell = shellInitSnapshot ? false : true;
    const resolvedShell = setResolvedShellLoginMode(resolvedCommand, useLoginShell);
    const requestWithSources = applyBashSourcesToExecutionRequest(request, {
      leadingSources: shellInitSnapshot
        ? [
            {
              optional: true,
              path: shellInitSnapshot.path,
              shellPath: shellInitSnapshot.shellPath,
            },
          ]
        : [],
      rootDir,
      sessionId,
      shellDialect: resolvedCommand.cwdDialect,
    });
    const capturePlan = createCwdCapturePlan(requestWithSources, {
      dialect: resolvedCommand.cwdDialect,
      platform: this.platform,
    });
    const command =
      capturePlan.command === requestWithSources.command
        ? requestWithSources.command.mode === "shell"
          ? applyResolvedShellCommand(resolvedShell, requestWithSources.command.command)
          : resolvedShell
        : resolveExecutionCommand(capturePlan.command, {
            cwd: request.cwd,
            env,
            platform: this.platform,
            resolvedShell,
          });
    // Row 3241: when the Bash output writer masks, the shell merges the command's own stderr into
    // stdout before sandbox wrapping. The prelude is applied to the spawn argv only; the approved
    // execution command and sandbox policy keep their real bytes.
    const sanitizedCommand = withSanitizedStderrPrelude(
      command,
      runOptions.outputMask !== undefined && request.command.mode === "shell",
    );
    // OS command sandbox (specs/command-sandbox.md): applied last, around the final shell argv.
    const sandboxed = await wrapSpawnCommandWithSandbox(
      sanitizedCommand,
      request.sandbox,
      this.commandSandboxStore,
      {
        homeDir: this.options.commandSandbox?.homeDir,
        tmpDir: this.options.commandSandbox?.tmpDir,
        platform: this.platform,
        herdFolderReady: this.herdSocketFolderReady,
        networkProxy: () => this.networkProxy,
        ...(runOptions.networkAccess ? { networkAccess: runOptions.networkAccess } : {}),
      },
    );
    const spawnCommand = sandboxed.command;
    const spawnEnv: NodeJS.ProcessEnv = {
      ...(command.envOverlay ? { ...env, ...command.envOverlay } : env),
      ...sandboxed.env,
    };
    if (request.command.mode === "shell" && request.command.shellProfile === "posix-bash") {
      // The shell's logical working folder is the one Orvlet names (a symlinked workspace keeps its
      // logical path for `cd ..`), and CDPATH never redirects `cd` (specs/approval-reviewer.md).
      if (request.cwd) spawnEnv.PWD = request.cwd;
      delete spawnEnv.CDPATH;
    }
    const baseOptions = {
      cwd: request.cwd,
      detached: true,
      env: spawnEnv,
      shell: spawnCommand.shell,
      stdio: [
        request.stdin === undefined ? "ignore" : "pipe",
        "pipe",
        "pipe",
      ] satisfies StdioOptions,
      windowsHide: true,
    };

    return {
      command: spawnCommand,
      cwdDialect: command.cwdDialect,
      cwdFilePath: capturePlan.cwdFilePath,
      spawnOptions: baseOptions,
      ...(sandboxed.release ? { release: sandboxed.release } : {}),
    };
  }

  /** Spawns the signed VM runner for a VM-isolated Bash command; it never falls back to the host. */
  private async prepareIsolatedVmChildSpawn(
    request: ExecutionRequest,
    enforcement: ExecutionSandboxEnforcement,
    runOptions: ExecutionRunOptions = {},
  ): Promise<PreparedChildSpawn> {
    const { settings, error } = await this.commandSandboxStore.readSettings();
    if (error) throw new Error(`The isolated VM could not run this command: ${error} The command was not run on this Mac.`);
    const env = buildExecutionEnv(request.env, {
      network: this.options.network,
      platform: this.platform,
      processEnv: this.processEnv,
      environmentPolicy: request.environmentPolicy ?? (await this.resolveEnvironmentPolicy()),
    });
    const vm = await prepareIsolatedVmSpawn({
      command:
        request.command.mode === "shell"
          ? {
              shell: withSanitizedShellPrelude(
                request.command.command,
                runOptions.outputMask !== undefined,
              ),
            }
          : { file: request.command.file, args: request.command.args ?? [] },
      hostCwd: request.cwd ?? enforcement.workspaceRoot ?? "",
      enforcement,
      resources: settings.isolatedVm,
      environment: env,
      offline: currentOfflineModeState()?.isOffline() === true,
      ...(this.options.commandSandbox?.homeDir ? { homeDir: this.options.commandSandbox.homeDir } : {}),
      ...(this.options.commandSandbox?.tmpDir ? { tmpDir: this.options.commandSandbox.tmpDir } : {}),
      ...(this.isolatedVmTestSeams.hasVirtualizationEntitlement
        ? { hasVirtualizationEntitlement: this.isolatedVmTestSeams.hasVirtualizationEntitlement }
        : {}),
    });
    return {
      command: vm.command,
      cwdDialect: "posix",
      spawnOptions: {
        cwd: request.cwd,
        detached: true,
        env: vm.env,
        shell: false,
        stdio: [request.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"] satisfies StdioOptions,
        windowsHide: true,
      },
      release: vm.release,
    };
  }

  /**
   * The shell the user selected in the settings file (specs/command-sandbox.md, "Selected shell")
   * replaces auto-detection for the Bash tool only; generic shell and exec commands are untouched.
   * An unreadable settings file leaves auto-detection in place (the sandbox policy reports the error).
   */
  private async applyUserSelectedShell(request: ExecutionRequest): Promise<ExecutionRequest> {
    const command = request.command;
    if (command.mode !== "shell" || command.shellProfile !== "posix-bash") return request;
    const { settings, error } = await this.commandSandboxStore.readSettings();
    if (error) return request;
    if (!settings.shell) {
      // A selection the user has since removed must not outlive the setting (a resumed session's
      // snapshot): drop it and auto-detect again.
      if (command.shellOverride?.source !== "user-config") return request;
      const { shellOverride: _removed, ...rest } = command;
      return { ...request, command: rest };
    }
    return {
      ...request,
      command: { ...command, shellOverride: userConfiguredShellSelection(settings.shell.path) },
    };
  }

  protected terminateProcessTree(child: ChildProcess, useBashProcessTreeStop: boolean): void {
    if (!child.pid) {
      child.kill("SIGTERM");
      return;
    }

    if (!useBashProcessTreeStop) {
      // The next generation of PPID only reaps Bash job-control transition PGID cleanup and general hooks,
      // For shell and argv execution, the existing process group boundaries must be preserved to avoid spreading repair capabilities to other callers.
      terminateGenericPosixProcessGroup(child);
      return;
    }

    const rootPid = child.pid;
    // Bash job control, pipelines, xargs and PTY can place the worker in a different PGID.
    // The two cleanup stages each handle the next generation of PPID, rather than remembering process identity across stages.
    void signalPosixProcessTree(rootPid, "SIGTERM");
    let timer!: NodeJS.Timeout;
    const escalation = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        try {
          process.kill(-rootPid, "SIGKILL");
        } catch {
          // A direct force group kill is only best effort; the entire tree kill will continue.
        }
        // shutdown waits for the actual checkboard and for signals to be sent; cleanup properties cannot be released when the kill tree has just started.
        void signalPosixProcessTree(rootPid, "SIGKILL").then(resolve);
      }, BASH_SIGTERM_TO_SIGKILL_MS);
      timer.unref?.();
    });
    this.pendingBashProcessTreeKills.set(escalation, timer);
    void escalation.finally(() => {
      this.pendingBashProcessTreeKills.delete(escalation);
    });
  }

  protected destroyChildOutputStreams(child: ChildProcess): void {
    child.stdout?.destroy();
    child.stderr?.destroy();
  }

  protected attachPipedOutput(
    child: ChildProcess,
    stdout: OutputCollector,
    stderr: OutputCollector,
    encoding: string | null,
    options: ExecutionRunOptions,
  ): void {
    for (const [name, collector] of [
      ["stdout", stdout],
      ["stderr", stderr],
    ] as const) {
      const stream = child[name];
      const decoder = createExecutionOutputStreamDecoder(encoding);
      stream?.on("data", (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        collector.append(buffer, stream);
        this.emit(options, {
          type: name,
          chunk: buffer,
          text: decoder.write(buffer),
          timestamp: new Date(),
        });
      });
    }
  }

  protected writeChildInput(
    child: ChildProcess,
    input: ExecutionRequest["stdin"],
  ): () => Error | undefined {
    let failure: Error | undefined;
    if (input !== undefined && child.stdin) {
      const capture = (error: Error) => {
        failure ??= error;
      };
      // The hook may close stdin early; asynchronous EPIPE must be listened for so the agent cannot crash.
      child.stdin.on("error", capture);
      try {
        child.stdin.end(input);
      } catch (error) {
        capture(error instanceof Error ? error : new Error(String(error)));
      }
    }
    return () => failure;
  }

  protected async drainChildOutput(
    child: ChildProcess,
    closed: Promise<void>,
    options: InternalExecutionRunOptions,
    terminationRequested: boolean,
  ): Promise<void> {
    if (await waitForPromise(closed, IO_DRAIN_TIMEOUT_MS)) return;
    // General argv/hook retains ownership of pipe EOF; Bash direct file writes will not enter this path.
    if (options.shouldRetainExecutionAfterRootExit?.() === true) {
      await closed;
      return;
    }
    if (!terminationRequested) this.terminateProcessTree(child, false);
    if (!(await waitForPromise(closed, IO_DRAIN_TIMEOUT_MS))) this.destroyChildOutputStreams(child);
  }
}
