import type { GlobalOptions, RunContext } from "@orvlet/shared-types";
import { loadBootstrapModule } from "./bootstrap-loader.js";
import type { RunDependencies } from "./cli-types.js";
import { applyCliRuntimeEnvSanitization, prepareCliRuntimeEnv } from "./env.js";
import { createRunnerRoutineAutomationPort } from "./environments/routines-automation-port.v153-row1368.js";
import { createAcpListenerFactory, parseListenAddress } from "./acp-listen/listener.js";

/** `--model` selects the model of ACP sessions only; elsewhere it is an error, not ignored. */
export function checkAcpModelScope(
  ctx: RunContext,
  model: string | undefined,
  command: string,
  hasPrompt = false,
): boolean {
  if (model === undefined || command === "acp" || hasPrompt) return true;
  ctx.stderr.write("--model can only be used with acp, exec, review, doctor --analyse or --prompt.\n");
  return false;
}

/**
 * `orvlet acp`: Agent Client Protocol server over stdio (specs/acp.md). stdout carries only ACP
 * messages; the process lifecycle is the same as `app-server` (see main.ts). No project `.env`
 * file is loaded: an editor starts this command inside the project, and project files must not
 * change the agent's environment.
 */
export async function runAcpCommand(
  ctx: RunContext,
  options: GlobalOptions,
  deps: RunDependencies,
  version: string,
  model: string | undefined,
  listen?: { listen?: string; printToken?: boolean },
): Promise<number> {
  try {
    const env = prepareCliRuntimeEnv(deps.env ?? process.env);
    applyCliRuntimeEnvSanitization(env);
    const bootstrap = await loadBootstrapModule();
    if (listen?.printToken) {
      // A short-lived signed bearer token for `--listen` clients (specs/client-protocol-extensions.md, row 1816).
      const secret = await bootstrap.loadAcpListenSecret(env);
      ctx.stdout.write(`${bootstrap.mintAcpBearerToken(secret)}\n`);
      return 0;
    }
    const { runOrvletAcpAgent } = bootstrap;
    const listener = listen?.listen
      ? createAcpListenerFactory(parseListenAddress(listen.listen), (info) =>
          ctx.stderr.write(`orvlet acp: listening on ${info.address} (token: ${bootstrap.resolveAcpListenSecretPath(env)}; run "orvlet acp --print-token" for a signed bearer token)\n`),
        )
      : undefined;
    await runOrvletAcpAgent({
      cwd: (deps.cwd ?? process.cwd)(),
      env,
      input: deps.protocolInput ?? ctx.stdin,
      output: ctx.stdout,
      stderr: ctx.stderr,
      ...(env.ORVLET_DISABLE_AUTOMATION_TOOLS !== "1"
        ? { createAutomationPort: (cwd: string) => createRunnerRoutineAutomationPort({ cwd, env }) }
        : {}),
      ...(model ? { model } : {}),
      ...(deps.protocolLifecycle ? { lifecycle: deps.protocolLifecycle } : {}),
      ...(listener ? { listener } : {}),
      version,
    });
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`Error: ${message}\n`);
    if (options.verbose && error instanceof Error && error.stack) {
      ctx.stderr.write(`${error.stack}\n`);
    }
    return 1;
  }
}
