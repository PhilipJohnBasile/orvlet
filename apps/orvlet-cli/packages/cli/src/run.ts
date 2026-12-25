import { createNodeLoggerFactory } from "@orvlet/adapters";
import type { PresentationSurface } from "@orvlet/core";
import type { UiLocale } from "@orvlet/i18n";
import type { GlobalOptions, RunContext } from "@orvlet/shared-types";
import { extractDisallowedToolsArgs, parseGlobalArgs } from "./arguments.js";
import { checkAcpModelScope } from "./acp-command.js";
import { CLI_VERSION } from "./cli-version.js";
import { admitConfigOverrides } from "./config-overrides.js";
import { resolveCliCwd } from "./cwd.js";
import { applyCliRuntimeEnvSanitization, loadCliDotenv, prepareCliRuntimeEnv } from "./env.js";
import { SAFE_MODE_ENV, SAFE_MODE_NOTICE } from "@orvlet/shared/safe-mode";
import { detectCliLocale } from "./locale.js";
import type { CliPermissionMode, CliResumeRequest, CliTargetRequest, RunDependencies } from "./cli-types.js";
import { isDwfChildInvocation } from "./dwf-child-command.js";
import { isPluginHostInvocation } from "./plugin-host-command.js";
import { runDomainWorkspaceCommand } from "./domain-workspace/dispatch.js";
import { writeHelp } from "./run-builtin-commands.js";
import {
  BROWSER_EXECUTABLE_REQUIRES_HEADLESS_ERROR,
  BROWSER_USE_SCOPE_ERROR,
  buildHeadlessTargetCommand,
  commandName,
  DEFAULT_HEADLESS_PROMPT_MODE,
  FORCE_MCS_SCOPE_ERROR,
  FULL_ACCESS_NOTICE,
  globalOptions,
  isForceMcsSupportedInvocation,
  isPresentationSurfaceSupportedInvocation,
  MEMORY_BENCH_SCOPE_ERROR,
  normalizeBrowserUse,
  normalizeLocaleOption,
  normalizeOutputOptions,
  normalizePresentationSurface,
  normalizePromptMode,
  normalizeTargetRequest,
  readHeadlessCaps,
  headlessFlagScopeError,
  isHeadlessRunCommand,
  SURFACE_SCOPE_ERROR,
  TARGET_CONFLICTS_WITH_PROMPT_ERROR,
} from "./run-options.js";
import { readStdinText } from "./stdin-text.js";
import {
  RESTRICTED_MODE_FULL_ACCESS_ERROR,
  RESTRICTED_MODE_NOTICE,
  withRestrictedModeDisallowedTools,
} from "@orvlet/shared/restricted-mode";

export type { RunDependencies } from "./cli-types.js";

const version = CLI_VERSION;

export const run = async (ctx: RunContext, deps: RunDependencies = {}): Promise<number> => {
  if (ctx.argv[0] === "__internal-search") {
    return (await import("./internal-search/embedded-search-cli.js")).runEmbeddedSearchCli(ctx.argv.slice(1), {
      cwd: (deps.cwd ?? process.cwd)(), stderr: ctx.stderr, stdin: ctx.stdin, stdout: ctx.stdout,
    });
  }
  if (isPluginHostInvocation(ctx.argv)) return (await import("./plugin-host-command.js")).runPluginHostCommand(ctx, ctx.argv.slice(1));
  // Same early boundary as plugin-host: SEA re-execs dwf child processes with the entry file at the end of argv.
  if (isDwfChildInvocation(ctx.argv)) return (await import("./dwf-child-command.js")).runDwfChildCommand(ctx, ctx.argv.slice(1));
  if (ctx.argv[0] === "hooks") return (await import("./hooks-trust-command.js")).runHooksCommand(ctx, deps, version);
  if (ctx.argv[0] === "extension") return (await import("./extension-test-command.js")).runExtensionCommand(ctx, ctx.argv.slice(1), deps);
  if (ctx.argv[0] === "eval") return (await import("./eval-command.js")).runEvalCommand(ctx, ctx.argv.slice(1), deps);
  if (ctx.argv[0] === "improve") return (await import("./improve/improve-command.js")).runImproveCommand(ctx, ctx.argv.slice(1), deps);
  if (ctx.argv[0] === "security") return (await import("./security/security-command.js")).runSecurityCommandFromCli(ctx, ctx.argv.slice(1), deps);
  if (ctx.argv[0] === "research") return (await import("./research/research-command.js")).runResearchCommand(ctx, ctx.argv.slice(1), deps);
  if (ctx.argv[0] === "health" || ctx.argv[0] === "filings" || ctx.argv[0] === "legal" || ctx.argv[0] === "analytics") {
    return runDomainWorkspaceCommand(ctx, ctx.argv[0], ctx.argv.slice(1), deps);
  }
  if (ctx.argv[0] === "agents" || ctx.argv[0] === "site" || ctx.argv[0] === "sessions") {
    return runDomainWorkspaceCommand(ctx, ctx.argv[0], ctx.argv.slice(1), deps);
  }
  if (ctx.argv[0] === "music-video") return (await import("./music-video/music-video-command.js")).runMusicVideoCommand(ctx, ctx.argv.slice(1));
  if (ctx.argv[0] === "route") {
    return (await import("./finished-work-routing/index.js")).runRouteCommand(ctx, ctx.argv.slice(1), { cwd: () => deps.cwd?.() ?? process.cwd() });
  }
  if (ctx.argv[0] === "audio") return (await import("./audio/audio-command.js")).runAudioCommand(ctx, ctx.argv.slice(1), deps);
  if (ctx.argv[0] === "music") return (await import("./music/music-command.js")).runMusicCommand(ctx, ctx.argv.slice(1), deps);
  if (ctx.argv[0] === "model3d") return (await import("./model3d/model3d-command.js")).runModel3dCommand(ctx, ctx.argv.slice(1), deps);
  if (ctx.argv[0] === "speech") return (await import("./speech/speech-command.js")).runSpeechCommand(ctx, ctx.argv.slice(1), deps);

  let parsed: ReturnType<typeof parseGlobalArgs>;
  let toolDisallowlist: readonly string[] | undefined;

  try {
    const extracted = extractDisallowedToolsArgs(ctx.argv);
    parsed = parseGlobalArgs(extracted.args);
    toolDisallowlist = extracted.toolDisallowlist;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`${message}\n\n`);
    writeHelp(ctx.stderr);
    return 1;
  }

  const command = commandName(parsed.positionals);
  const headlessScopeError = headlessFlagScopeError(parsed.values, command);
  if (headlessScopeError) {
    ctx.stderr.write(`${headlessScopeError}\n`);
    return 1;
  }

  let locale: UiLocale | undefined;
  try {
    locale = normalizeLocaleOption(parsed.values.locale as string | undefined);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`${message}\n`);
    return 1;
  }

  let mode: CliPermissionMode | undefined;
  let browserUse: GlobalOptions["browserUse"];
  let presentationSurface: PresentationSurface;
  try {
    const configOverrides = admitConfigOverrides(parsed.values, command);
    mode = normalizePromptMode(
      (parsed.values.mode as string | undefined) ?? configOverrides?.permission?.mode,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`${message}\n`);
    return 1;
  }

  try {
    browserUse = normalizeBrowserUse(parsed.values["browser-use"] as string | undefined);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`${message}\n`);
    return 1;
  }
  try {
    presentationSurface = normalizePresentationSurface(parsed.values.surface as string | undefined);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`${message}\n`);
    return 1;
  }
  const browserExecutable = parsed.values["browser-executable"] as string | undefined;
  if (browserExecutable !== undefined && browserUse !== "headless") {
    ctx.stderr.write(`${BROWSER_EXECUTABLE_REQUIRES_HEADLESS_ERROR}\n`);
    return 1;
  }

  const resumeRequest: CliResumeRequest = {
    continueSession: parsed.values.continue === true,
    resumeSessionId: parsed.values.resume as string | undefined,
  };
  if (resumeRequest.continueSession && resumeRequest.resumeSessionId) {
    ctx.stderr.write("--resume and --continue cannot be used together.\n");
    return 1;
  }

  const env = prepareCliRuntimeEnv(deps.env ?? process.env);
  // Safe mode (specs/safe-mode.md): this run and every agent process it starts load no extension,
  // plugin, hook, skill, MCP server, custom instruction or status script. Nothing is changed.
  if (parsed.values["safe-mode"] === true) {
    env[SAFE_MODE_ENV] = "1";
    if (!deps.env) process.env[SAFE_MODE_ENV] = "1";
    ctx.stderr.write(`${SAFE_MODE_NOTICE}\n`);
  }
  const detectedLocale = detectCliLocale(env);
  let outputFormat: GlobalOptions["outputFormat"];
  try {
    outputFormat = normalizeOutputOptions(parsed.values);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`${message}\n`);
    return 1;
  }
  const options = globalOptions(
    parsed.values,
    locale,
    detectedLocale,
    browserUse,
    browserExecutable,
    outputFormat,
  );
  const forceMcs = parsed.values["force-mcs"] === true;
  let targetRequest: CliTargetRequest | undefined;
  try {
    targetRequest = normalizeTargetRequest(parsed.values);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`${message}\n`);
    return 1;
  }

  if (targetRequest && typeof parsed.values.prompt === "string") {
    ctx.stderr.write(`${TARGET_CONFLICTS_WITH_PROMPT_ERROR}\n`);
    return 1;
  }

  if (
    parsed.values.surface !== undefined &&
    !isPresentationSurfaceSupportedInvocation({
      positionals: parsed.positionals,
      prompt: parsed.values.prompt as string | undefined,
      targetRequest,
    })
  ) {
    ctx.stderr.write(`${SURFACE_SCOPE_ERROR}\n`);
    return 1;
  }

  if (parsed.values.help === true) {
    writeHelp(ctx.stdout, options.locale, options.detectedLocale);
    return 0;
  }

  if (parsed.values.version === true) {
    ctx.stdout.write(`orvlet ${version}\n`);
    return 0;
  }

  if (
    options.memoryBench &&
    (typeof parsed.values.prompt !== "string" || parsed.positionals.length > 0)
  ) {
    ctx.stderr.write(`${MEMORY_BENCH_SCOPE_ERROR}\n`);
    return 1;
  }

  const acpModel = parsed.values.model as string | undefined;
  if (
    !checkAcpModelScope(
      ctx,
      acpModel,
      command,
      typeof parsed.values.prompt === "string" ||
        isHeadlessRunCommand(command) ||
        // `orvlet doctor --analyse --model …` (specs/doctor-repairs.md, CLI).
        (command === "doctor" && (parsed.values.analyse === true || parsed.values.analyze === true)) ||
        command === "triage",
    )
  ) {
    return 1;
  }
  const agentProfile = parsed.values["agent-profile"] as string | undefined;
  if (
    agentProfile !== undefined &&
    typeof parsed.values.prompt !== "string" &&
    command !== "exec"
  ) {
    ctx.stderr.write("--agent-profile can only be used with --prompt or exec.\n");
    return 1;
  }

  if (
    browserUse === "headless" &&
    !isForceMcsSupportedInvocation({
      positionals: parsed.positionals,
      prompt: parsed.values.prompt as string | undefined,
      targetRequest,
    })
  ) {
    ctx.stderr.write(`${BROWSER_USE_SCOPE_ERROR}\n`);
    return 1;
  }

  if (
    forceMcs &&
    !isForceMcsSupportedInvocation({
      positionals: parsed.positionals,
      prompt: parsed.values.prompt as string | undefined,
      targetRequest,
    })
  ) {
    ctx.stderr.write(`${FORCE_MCS_SCOPE_ERROR}\n`);
    return 1;
  }

  let workingDirectory: string;
  try {
    workingDirectory = resolveCliCwd({
      cwd: deps.cwd ?? process.cwd,
      requestedCwd: parsed.values.cwd as string | undefined,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`${message}\n`);
    return 1;
  }

  const logger =
    deps.logger ?? createNodeLoggerFactory({ env }).createLogger("orvlet").child({ module: "cli" });
  // A denied .env key is reported once per file (the TUI reloads .env for /new and /resume). It goes
  // to the CLI log; headless runs also print it to stderr, the TUI does not (it would corrupt the screen).
  const printsDotenvWarnings =
    typeof parsed.values.prompt === "string" ||
    targetRequest !== undefined ||
    isHeadlessRunCommand(command);
  const warnedDotenvMessages = new Set<string>();
  const commandDeps: RunDependencies = {
    ...deps,
    cwd: () => workingDirectory,
    env,
    logger,
    loadDotenv: (dotenvOptions = {}) => {
      const dotenvResult = (deps.loadDotenv ?? loadCliDotenv)({
        ...dotenvOptions,
        warn: (message) => {
          dotenvOptions.warn?.(message);
          if (warnedDotenvMessages.has(message)) return;
          warnedDotenvMessages.add(message);
          logger.warn(message);
          if (printsDotenvWarnings) ctx.stderr.write(`${message}\n`);
        },
      });
      applyCliRuntimeEnvSanitization(dotenvOptions.env ?? env);
      return dotenvResult;
    },
  };

  // Restricted mode (specs/headless-cli.md): no Full access, the risky tools removed, and the
  // runtime told to ignore allow lists, saved allow rules, MCP servers and hooks.
  const restricted = parsed.values.restricted === true;
  if (restricted) {
    if (mode === "yolo") {
      ctx.stderr.write(`${RESTRICTED_MODE_FULL_ACCESS_ERROR}\n`);
      return 1;
    }
    toolDisallowlist = withRestrictedModeDisallowedTools(toolDisallowlist);
    ctx.stderr.write(`${RESTRICTED_MODE_NOTICE}\n`);
  }
  const caps = readHeadlessCaps(ctx, parsed.values);
  if (caps === null) return 1;
  const restrictedHooks = { ...(restricted ? { restricted: true as const } : {}), ...(caps ? { caps } : {}) };

  // Headless runs are Ask before changes unless Full access is chosen on this command line
  // (specs/headless-cli.md); the choice is announced like `exec` does.
  if ((typeof parsed.values.prompt === "string" || targetRequest) && mode === "yolo") {
    ctx.stderr.write(`${FULL_ACCESS_NOTICE}\n`);
  }

  if (typeof parsed.values.prompt === "string") {
    let promptText = parsed.values.prompt;
    if (promptText === "-") {
      try {
        promptText = await readStdinText(ctx.stdin);
      } catch (error) {
        ctx.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
      }
    }
    const { runPrompt } = await import("./prompt-command.js");
    return await runPrompt(
      ctx,
      promptText,
      parsed.values.attach ?? [],
      options,
      commandDeps,
      version,
      mode ?? DEFAULT_HEADLESS_PROMPT_MODE,
      resumeRequest,
      toolDisallowlist,
      forceMcs,
      presentationSurface,
      {
        ...(acpModel ? { model: acpModel } : {}),
        ...(agentProfile ? { agentProfile } : {}),
      },
      { ...restrictedHooks, ...(parsed.values.verbatim === true ? { verbatim: true } : {}) },
    );
  }

  if (targetRequest) {
    const { runPrompt } = await import("./prompt-command.js");
    return await runPrompt(
      ctx,
      buildHeadlessTargetCommand(targetRequest),
      [],
      options,
      commandDeps,
      version,
      mode ?? DEFAULT_HEADLESS_PROMPT_MODE,
      resumeRequest,
      toolDisallowlist,
      forceMcs,
      presentationSurface,
      {},
      restrictedHooks,
    );
  }

  const { dispatchCliCommand } = await import("./run-dispatch.js");
  return await dispatchCliCommand({
    ctx,
    options,
    commandDeps,
    parsed,
    command,
    version,
    mode,
    resumeRequest,
    toolDisallowlist,
    forceMcs,
    presentationSurface,
    workingDirectory,
    restricted,
    acpModel,
    agentProfile,
    ...(caps ? { caps } : {}),
  });
};
