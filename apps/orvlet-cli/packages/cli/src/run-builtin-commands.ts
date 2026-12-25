// Built-in subcommands of `run` that need no session: help, doctor and the Orvlet protocol server
// (split from run.ts; behavior unchanged).
import { homedir } from "node:os";
import { readCursorImportBundle } from "./cursor-import-refresh.js";
import { color, formatJson, getRuntimeInfo, scanHarnessExposure, supportsColor, type PresentationSurface } from "@orvlet/core";
import type { UiLocale } from "@orvlet/i18n";
import type { GlobalOptions, RunContext } from "@orvlet/shared-types";
import { loadBootstrapModule } from "./bootstrap-loader.js";
import type { RunDependencies } from "./cli-types.js";
import { CLI_VERSION as version } from "./cli-version.js";
import { applyCliRuntimeEnvSanitization, prepareCliRuntimeEnv } from "./env.js";
import { formatCliHelp } from "./help.js";
import { CLI_COMMAND_NAME, CLI_PROCESS_NAME } from "./process-name.js";
import { collectExposureInputs } from "./security/security-exposure-command.js";

/** Doctor's config exposure counts (specs/harness-exposure-scan.md); never paths or messages. */
async function configExposures(workingDirectory: string): Promise<{ high: number; medium: number; low: number } | { error: string }> {
  try {
    const findings = scanHarnessExposure(await collectExposureInputs(homedir(), workingDirectory));
    const count = (severity: string) => findings.filter((finding) => finding.severity === severity).length;
    return { high: count("high"), medium: count("medium"), low: count("low") };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function exposureLine(exposures: Awaited<ReturnType<typeof configExposures>>): string {
  if ("error" in exposures) return `config exposures: scan could not finish (${exposures.error})`;
  const parts = (["high", "medium", "low"] as const).filter((severity) => exposures[severity] > 0).map((severity) => `${exposures[severity]} ${severity}`);
  return parts.length === 0 ? "config exposures: none found (heuristic)" : `config exposures: ${parts.join(" · ")} (orvlet security exposure for details)`;
}

export const writeHelp = (
  stdout: NodeJS.WriteStream,
  locale?: UiLocale,
  detectedLocale?: GlobalOptions["detectedLocale"],
): void => {
  stdout.write(formatCliHelp(version, locale, detectedLocale));
};

export const runDoctor = async (ctx: RunContext, options: GlobalOptions, workingDirectory: string): Promise<number> => {
  const runtime = getRuntimeInfo();
  const exposures = await configExposures(workingDirectory);
  const payload = {
    cli: {
      name: CLI_COMMAND_NAME,
      processName: CLI_PROCESS_NAME,
      version,
    },
    runtime: {
      arch: runtime.arch,
      cwd: workingDirectory,
      execPath: runtime.execPath,
      node: runtime.node,
      platform: runtime.platform,
      processTitle: process.title,
      sea: runtime.sea,
    },
    packaging: {
      default: "node-bundle",
      sea: "optional",
    },
    configExposures: exposures,
  };

  if (options.json) {
    ctx.stdout.write(formatJson(payload));
    return 0;
  }

  const colors = supportsColor(ctx.stdout, options.noColor);
  ctx.stdout.write(`${color.bold("orvlet doctor", colors)}\n`);
  ctx.stdout.write(`version: ${payload.cli.version}\n`);
  ctx.stdout.write(`process: ${payload.runtime.processTitle}\n`);
  ctx.stdout.write(`node: ${payload.runtime.node}\n`);
  ctx.stdout.write(`platform: ${payload.runtime.platform}/${payload.runtime.arch}\n`);
  ctx.stdout.write(`sea: ${payload.runtime.sea ? "yes" : "no"} (${payload.packaging.sea})\n`);
  ctx.stdout.write(`default artifact: ${payload.packaging.default}\n`);
  ctx.stdout.write(`${exposureLine(exposures)}\n`);

  if (options.verbose) {
    ctx.stdout.write(`execPath: ${payload.runtime.execPath}\n`);
    ctx.stdout.write(`cwd: ${payload.runtime.cwd}\n`);
  }

  return 0;
};

export const runOrvletProtocolCommand = async (
  ctx: RunContext,
  options: GlobalOptions,
  deps: RunDependencies,
  presentationSurface: PresentationSurface,
  prepareStorageOnly = false,
): Promise<number> => {
  try {
    const env = prepareCliRuntimeEnv(deps.env ?? process.env);
    const workingDirectory = (deps.cwd ?? process.cwd)();
    // The desktop protocol inherits the Host environment. A workspace cannot add settings to it.
    applyCliRuntimeEnvSanitization(env);

    const runProtocolAgent =
      deps.runOrvletProtocolAgent ?? (await loadBootstrapModule()).runOrvletProtocolAgent;
    await runProtocolAgent({
      lifecycle: deps.protocolLifecycle,
      cwd: workingDirectory,
      env,
      input: deps.protocolInput ?? ctx.stdin,
      output: ctx.stdout,
      presentationSurface,
      prepareStorageOnly,
      version,
      // Desktop resume refreshes an explicitly imported Cursor conversation (specs/imported-agent-chat-sync-v153-row-1395.md).
      readCursorImportSource: (composerId) => readCursorImportBundle(composerId, env.HOME?.trim() || undefined),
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
};
