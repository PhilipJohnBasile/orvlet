import { interceptTuiStderr, isTuiInvocation } from "./tui-stderr.js";
import { interceptKnownRuntimeWarnings } from "./runtime-warnings.js";
import { installStderrConsoleBoundary } from "./protocol-console.js";
import { setCliProcessTitle } from "./process-name.js";
import { applyCliRuntimeEnvSanitization } from "./env.js";
import { ensureSeaRuntimeTools } from "./sea-runtime-tools.js";
import { isPluginHostInvocation, runPluginHostCommand } from "./plugin-host-command.js";
import { scheduleCliExitWatchdog } from "./shutdown.js";
import { installCliProcessErrorBoundary } from "./process-errors.js";
import { installProtocolStderrBoundary } from "./protocol-stderr.js";
import { createProtocolProcessLifecycle } from "./protocol-lifecycle.js";
import { isProtocolServerInvocation } from "./arguments.js";
import { isLightCommandInvocation, isMcpServeInvocation } from "./mcp-serve/invocation.js";
import { isEngineInvocation } from "./engine-logs/invocation.js";
import { isFoundryInvocation } from "./foundry/command.js";
import { CLI_VERSION } from "./cli-version.js";
import { installOfflineGuardForProcess } from "@orvlet/shared/offline-guard";

void main();

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // The storage mode can also be operated by Host Worker; it cannot change the whole Host process name.
  if (!argv.includes("--prepare-storage")) setCliProcessTitle();
  // The actual orvlet CLI may still have a small number of paths that read process.env directly in-process.
  // First clean the NODE_ENV, agent and certificate variables injected into the user's shell; network variables are kept only for the subsequent Bash/tool child processes.
  applyCliRuntimeEnvSanitization(process.env);
  // Work offline (specs/offline-mode.md): follows the desktop settings file in every CLI process.
  await installOfflineGuardForProcess("agent");
  if (isLightCommandInvocation(argv)) {
    // These commands bypass the agent runtime and provider setup. Most do not open storage;
    // `orvlet execpolicy check` reads only the local project's saved rules (specs/headless-cli.md).
    try {
      const { runLightCommand } = await import("./light-commands.js");
      process.exitCode = await runLightCommand({
        argv,
        stdin: process.stdin,
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
        cwd: () => process.cwd(),
        version: CLI_VERSION,
      });
    } catch (error: unknown) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    } finally {
      scheduleCliExitWatchdog({ exitCode: normalizeProcessExitCode(process.exitCode) });
    }
    return;
  }
  if (isMcpServeInvocation(argv)) {
    // `orvlet mcp serve` (specs/mcp-server-mode.md): stdout is reserved for MCP, so console output
    // goes to stderr, and no agent runtime, provider environment or storage is loaded.
    const restoreConsole = installStderrConsoleBoundary(process.stderr);
    try {
      const { runMcpServeCommand } = await import("./mcp-serve/command.js");
      process.exitCode = await runMcpServeCommand({
        argv: argv.slice(1),
        stdin: process.stdin,
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
        version: CLI_VERSION,
      });
    } catch (error: unknown) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    } finally {
      restoreConsole();
      scheduleCliExitWatchdog({ exitCode: normalizeProcessExitCode(process.exitCode) });
    }
    return;
  }
  if (argv[0] === "external-agent" && argv[1] === "__keeper") {
    // The agent keeper (specs/external-agents.md, "Keep external agents running after quit"): no
    // agent runtime, provider environment or storage is loaded.
    const { runAgentKeeperProgram } = await import("@orvlet/shared/agent-keeper-program");
    process.exit(await runAgentKeeperProgram());
  }
  if (isFoundryInvocation(argv)) {
    try {
      const { runFoundryCommand } = await import("./foundry/command.js");
      process.exitCode = await runFoundryCommand({
        argv: argv.slice(1),
        stdout: process.stdout,
        stderr: process.stderr,
      });
    } catch (error: unknown) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    } finally {
      scheduleCliExitWatchdog({ exitCode: normalizeProcessExitCode(process.exitCode) });
    }
    return;
  }
  if (isEngineInvocation(argv)) {
    // `orvlet engine logs` (specs/orvlet-engine.md, "Live log stream"): reads the engine's log file;
    // no agent runtime, provider environment or storage is loaded.
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      const { runEngineCommand } = await import("./engine-logs/command.js");
      process.exitCode = await runEngineCommand({
        argv: argv.slice(1),
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
        signal: controller.signal,
      });
    } catch (error: unknown) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      scheduleCliExitWatchdog({ exitCode: normalizeProcessExitCode(process.exitCode) });
    }
    return;
  }
  if (!argv.includes("--prepare-storage") && !isPluginHostInvocation(argv)) {
    // Local diagnostic recording (specs/local-diagnostic-recording.md): one recorder per agent process;
    // it keeps nothing unless the user turned recording on with `orvlet diagnostics enable`.
    const { installDiagnosticRecorderForProcess } = await import("./diagnostics/diagnostic-recorder.js");
    installDiagnosticRecorderForProcess({ argv, cliVersion: CLI_VERSION, env: process.env });
    // Local task event archive (specs/local-task-event-archive.md): keeps nothing unless the user
    // turned it on with `orvlet task-events enable`.
    const { installTaskEventRecorderForProcess } = await import("./task-events/task-event-recorder.js");
    installTaskEventRecorderForProcess({ env: process.env });
  }
  const isProtocol = isProtocolServerInvocation(argv);
  const isTui = isTuiInvocation(argv);
  if (isProtocol) installProtocolStderrBoundary(process.stderr);
  const lifecycle =
    isProtocol && !argv.includes("--prepare-storage")
      ? createProtocolProcessLifecycle({ stopOnInputEnd: !(argv.includes("acp") && argv.some((arg) => arg === "--listen" || arg.startsWith("--listen="))) })
      : undefined;
  // stdout of app-server/agent-server is strictly reserved for the Orvlet Protocol and third-party SDKs.
  // Normal console.debug output cannot be written directly to stdout; it must be routed through run/bootstrap first.
  // console output at process level is uniformly directed to stderr; otherwise a stray line of ordinary logs would trigger a JSON parsing failure in the transport layer.
  // TUI also has exclusive access to stdout; the AI SDK's first prompt uses console.info, which cannot be captured by redirecting stderr.
  const restoreConsole =
    isProtocol || isTui ? installStderrConsoleBoundary(process.stderr) : undefined;
  const runtimeWarnings = interceptKnownRuntimeWarnings(process.stderr);
  const tuiStderr = isTui ? interceptTuiStderr(process.stderr) : undefined;
  const stderr = tuiStderr?.passthrough ?? process.stderr;
  const disposeProcessErrorBoundary = isProtocol
    ? installCliProcessErrorBoundary({
        stderr,
        onFatal: (reason) => {
          if (lifecycle)
            lifecycle.requestShutdown(new Error("Uncaught process error", { cause: reason }));
          else process.exit(1);
        },
      })
    : undefined;

  try {
    if (!argv.includes("--prepare-storage"))
      Object.assign(process.env, await ensureSeaRuntimeTools());
    lifecycle?.signal.throwIfAborted();
    const context = {
      argv,
      stderr,
      stdin: process.stdin,
      stdout: process.stdout,
    };
    // plugin-host carries only the plugins; importing it first evaluates the Agent, Tool registration and workflow modules,
    // Even if no AgentRuntime was created, it causes every MCP subprocess to hold a complete set of business dependencies.
    if (isPluginHostInvocation(argv)) {
      process.exitCode = await runPluginHostCommand(context, argv.slice(1));
      return;
    }
    if (!argv.includes("--prepare-storage")) {
      const { prepareCliProviderRuntimeEnv } = await import("./provider-runtime-env.js");
      Object.assign(
        process.env,
        await prepareCliProviderRuntimeEnv({
          argv,
          env: process.env,
        }),
      );
    }
    lifecycle?.signal.throwIfAborted();
    const { run } = await import("./run.js");
    lifecycle?.signal.throwIfAborted();
    const exitCode = await run(context, {
      protocolLifecycle: lifecycle,
      protocolInput: lifecycle?.input,
    });

    process.exitCode = exitCode;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`${message}\n`);
    process.exitCode = 1;
  } finally {
    await waitForPendingWarnings();
    // The life cycle and stderr guard Always retained until the actual withdrawal, the delayed errors cannot be returned to the wrong flow.
    if (lifecycle) {
      await lifecycle.complete(normalizeProcessExitCode(process.exitCode));
    } else {
      if (tuiStderr) {
        tuiStderr.restore();
      }
      runtimeWarnings.restore();
      disposeProcessErrorBoundary?.();
      // plugin-host of main() in MCP server.connect() It will come back when it is finished, but at this time
      // stdio handle It is the condition of survival of the service CLI watchdog It cannot be misunderstood as a discharge and forced.
      const exitCode = normalizeProcessExitCode(process.exitCode);
      if (!isPluginHostInvocation(argv) || exitCode !== 0) {
        scheduleCliExitWatchdog({ exitCode });
      }
      restoreConsole?.();
    }
  }
}

function normalizeProcessExitCode(exitCode: string | number | null | undefined): number {
  if (typeof exitCode === "number" && Number.isInteger(exitCode)) return exitCode;
  if (typeof exitCode === "string") {
    const parsed = Number(exitCode);
    if (Number.isInteger(parsed)) return parsed;
  }
  return 0;
}

function waitForPendingWarnings(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
