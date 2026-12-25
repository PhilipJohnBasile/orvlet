// Global option parsing and scope checks for `run` (split from run.ts; no behavior of its own).
import type { PresentationSurface } from "@orvlet/core";
import {
  RESTRICTED_MODE_ENABLE_MCP_ERROR,
  RESTRICTED_MODE_SCOPE_ERROR,
} from "@orvlet/shared/restricted-mode";
import { getOrvletCopy, isUiLocale, type UiLocale } from "@orvlet/i18n";
import { TUI_LOOKS } from "@orvlet/contracts";
import type { GlobalOptions, GlobalOutputFormat, RunContext } from "@orvlet/shared-types";
import type { parseGlobalArgs } from "./arguments.js";
import type { CliPermissionMode, CliTargetRequest } from "./cli-types.js";
import type { PluginsCommandFlags } from "./plugins-command.js";
import { configOverrideInput } from "./config-overrides.js";

const EMPTY_TARGET_ERROR = "--target requires non-empty text.";
// `orvlet -p` is as strict as `orvlet exec` (specs/headless-cli.md): Ask before changes, with
// everything that would ask denied. Full access only with an explicit `--mode yolo`.
export const DEFAULT_HEADLESS_PROMPT_MODE: CliPermissionMode = "build";
export const FULL_ACCESS_NOTICE = "Full access: tools run without asking for this run.";
export const FORCE_MCS_SCOPE_ERROR =
  "--force-mcs can only be used with --prompt, --target, or tui.";
const TARGET_REPLACE_REQUIRES_TARGET_ERROR = "--target-replace requires --target.";
export const TARGET_CONFLICTS_WITH_PROMPT_ERROR =
  '--target cannot be used with --prompt. Use either --target <objective> or --prompt "/goal <objective>".';
export const BROWSER_EXECUTABLE_REQUIRES_HEADLESS_ERROR =
  "--browser-executable requires --browser-use=headless.";
export const BROWSER_USE_SCOPE_ERROR =
  "--browser-use=headless can only be used with --prompt, --target, or tui.";
export const SURFACE_SCOPE_ERROR =
  "--surface can only be used with --prompt, --target, app-server, or agent-server.";
export const MEMORY_BENCH_SCOPE_ERROR = "--memory-bench can only be used with -p/--prompt.";

export const pluginsCommandFlags = (
  values: ReturnType<typeof parseGlobalArgs>["values"],
): PluginsCommandFlags => ({
  ...(values.all === true ? { all: true } : {}),
  ...(values.available === true ? { available: true } : {}),
  ...(values["keep-data"] === true ? { keepData: true } : {}),
  ...(values["dry-run"] === true ? { dryRun: true } : {}),
  ...(typeof values.scope === "string" ? { scope: values.scope } : {}),
  ...(Array.isArray(values.sparse) ? { sparse: values.sparse as string[] } : {}),
});

export const commandName = (positionals: string[]): string => positionals[0] ?? "tui";

export const isForceMcsSupportedInvocation = (input: {
  positionals: string[];
  prompt?: string;
  targetRequest?: CliTargetRequest;
}): boolean =>
  typeof input.prompt === "string" ||
  input.targetRequest !== undefined ||
  commandName(input.positionals) === "tui";

export const isPresentationSurfaceSupportedInvocation = (input: {
  positionals: string[];
  prompt?: string;
  targetRequest?: CliTargetRequest;
}): boolean => {
  const command = commandName(input.positionals);
  return (
    typeof input.prompt === "string" ||
    input.targetRequest !== undefined ||
    command === "app-server" ||
    command === "agent-server"
  );
};

export const globalOptions = (
  values: ReturnType<typeof parseGlobalArgs>["values"],
  locale: UiLocale | undefined,
  detectedLocale: GlobalOptions["detectedLocale"],
  browserUse: GlobalOptions["browserUse"],
  browserExecutable: GlobalOptions["browserExecutable"],
  outputFormat: GlobalOptions["outputFormat"],
): GlobalOptions => {
  return {
    ...(configOverrideInput(values) ? { configOverrides: configOverrideInput(values) } : {}),
    browserExecutable,
    browserUse,
    detectedLocale,
    force: values.force === true,
    json: values.json === true,
    locale,
    ...(values["memory-bench"] === true ? { memoryBench: true } : {}),
    noColor: values["no-color"] === true,
    ...(outputFormat ? { outputFormat } : {}),
    ...(typeof values["design-outline"] === "string" && values["design-outline"].trim() ? { designOutline: values["design-outline"] } : {}),
    ...(values["screen-reader"] === true ? { screenReader: true } : {}),
    ...(typeof values.look === "string" ? { look: normalizeLookOption(values.look) } : {}),
    verbose: values.verbose === true,
  };
};

const OUTPUT_FORMATS: readonly GlobalOutputFormat[] = ["text", "json", "stream-json"];

/** Validates --output-format and --look before any work starts; returns the output format. */
export const normalizeOutputOptions = (
  values: ReturnType<typeof parseGlobalArgs>["values"],
): GlobalOutputFormat | undefined => {
  if (typeof values.look === "string") normalizeLookOption(values.look);
  return normalizeOutputFormat(values["output-format"] as string | undefined);
};

/** Validate --look (specs/tui-retro-look.md); an unknown name is an error, not a silent default. */
export const normalizeLookOption = (value: string): NonNullable<GlobalOptions["look"]> => {
  const name = value.trim().toLowerCase();
  if ((TUI_LOOKS as readonly string[]).includes(name)) return name as NonNullable<GlobalOptions["look"]>;
  throw new Error(`--look must be one of ${TUI_LOOKS.join(", ")} (received: ${value}).`);
};

/**
 * Validate --output-format. Rejecting an unknown value matters more than it
 * looks: a caller that misspells it would otherwise get plain text back and
 * silently parse nothing.
 */
export const normalizeOutputFormat = (
  value: string | undefined,
): GlobalOutputFormat | undefined => {
  if (value === undefined) return undefined;
  if ((OUTPUT_FORMATS as readonly string[]).includes(value)) return value as GlobalOutputFormat;
  throw new Error(
    `--output-format must be one of ${OUTPUT_FORMATS.join(", ")} (received: ${value}).`,
  );
};

export const normalizeLocaleOption = (value: string | undefined): UiLocale | undefined => {
  if (value === undefined) return undefined;
  if (isUiLocale(value)) return value;
  throw new Error(getOrvletCopy().cli.errors.localeUnsupported(value));
};

export const normalizePromptMode = (value: string | undefined): CliPermissionMode | undefined => {
  if (value === undefined) return undefined;
  const mode = value.toLowerCase();
  if (mode === "build" || mode === "plan" || mode === "edit" || mode === "yolo") return mode;
  throw new Error(`Unsupported --mode value: ${value}. Supported modes: build, edit, plan, yolo.`);
};

export const normalizeBrowserUse = (value: string | undefined): GlobalOptions["browserUse"] => {
  if (value === undefined) return undefined;
  if (value.toLowerCase() === "headless") return "headless";
  throw new Error(`Unsupported --browser-use value: ${value}. Supported value: headless.`);
};

export const normalizePresentationSurface = (value: string | undefined): PresentationSurface => {
  if (value === undefined || value.toLowerCase() === "terminal") return "terminal";
  if (value.toLowerCase() === "desktop") return "orvlet_desktop";
  throw new Error(`Unsupported --surface value: ${value}. Supported surfaces: terminal, desktop.`);
};

export const normalizeTargetRequest = (
  values: ReturnType<typeof parseGlobalArgs>["values"],
): CliTargetRequest | undefined => {
  const rawTarget = values.target as string | undefined;
  const replaceExisting = values["target-replace"] === true;
  if (rawTarget === undefined) {
    if (replaceExisting) {
      throw new Error(TARGET_REPLACE_REQUIRES_TARGET_ERROR);
    }
    return undefined;
  }

  const objective = rawTarget.trim();
  if (objective.length === 0) {
    throw new Error(EMPTY_TARGET_ERROR);
  }

  return {
    objective,
    replaceExisting,
  };
};

export const buildHeadlessTargetCommand = (targetRequest: CliTargetRequest): string =>
  targetRequest.replaceExisting
    ? `/goal replace ${targetRequest.objective}`
    : `/goal ${targetRequest.objective}`;

const CAP_FLAGS = ["max-turns", "max-budget-usd", "token-budget"] as const;
export const CAP_FLAGS_SCOPE_ERROR = "--max-turns, --max-budget-usd and --token-budget can only be used with exec, --prompt or --target.";

/**
 * `--max-turns`, `--max-budget-usd` and `--token-budget` (specs/sdk-host-control.md, row 1894): the
 * caps, `undefined` when none was given, or `null` after an invalid one was reported on standard error.
 */
export function readHeadlessCaps(
  ctx: RunContext,
  values: ReturnType<typeof parseGlobalArgs>["values"],
): { maxTurns?: number; maxCostUsd?: number; tokenBudget?: number } | undefined | null {
  const number = (flag: (typeof CAP_FLAGS)[number], integer: boolean, max: number): number | string | undefined => {
    const raw = values[flag];
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0 || value > max || (integer && !Number.isInteger(value)))
      return `--${flag} needs ${integer ? "a whole number" : "a number"} above 0 and at most ${max}.`;
    return value;
  };
  const maxTurns = number("max-turns", true, 10_000);
  const maxCostUsd = number("max-budget-usd", false, 1_000_000);
  const tokenBudget = number("token-budget", true, 100_000_000);
  const invalid = [maxTurns, maxCostUsd, tokenBudget].find((value) => typeof value === "string");
  if (invalid !== undefined) {
    ctx.stderr.write(`${invalid}\n`);
    return null;
  }
  const caps = {
    ...(maxTurns !== undefined ? { maxTurns: maxTurns as number } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd: maxCostUsd as number } : {}),
    ...(tokenBudget !== undefined ? { tokenBudget: tokenBudget as number } : {}),
  };
  return Object.keys(caps).length > 0 ? caps : undefined;
}

const EXEC_ONLY_VALUE_FLAGS = ["output-schema", "output-last-message", "approval-policy"] as const;
const REVIEW_ONLY_FLAGS = ["uncommitted", "staged", "base", "commit"] as const;

/**
 * `exec` and `review` flags are parsed globally (one strict parser) but only mean something for
 * their command; anywhere else they are an error, never silently ignored (specs/headless-cli.md).
 */
export const headlessFlagScopeError = (
  values: ReturnType<typeof parseGlobalArgs>["values"],
  command: string,
): string | undefined => {
  if (command !== "exec" && EXEC_ONLY_VALUE_FLAGS.some((flag) => values[flag] !== undefined)) {
    return "--output-schema, -o/--output-last-message and --approval-policy can only be used with exec.";
  }
  if (
    CAP_FLAGS.some((flag) => values[flag] !== undefined) &&
    command !== "exec" &&
    values.prompt === undefined &&
    values.target === undefined
  ) {
    return CAP_FLAGS_SCOPE_ERROR;
  }
  if (command !== "review" && REVIEW_ONLY_FLAGS.some((flag) => values[flag] !== undefined)) {
    return "--uncommitted, --staged, --base and --commit can only be used with review.";
  }
  if (
    values.restricted === true &&
    command !== "exec" &&
    values.prompt === undefined &&
    values.target === undefined
  ) {
    return RESTRICTED_MODE_SCOPE_ERROR;
  }
  if (command !== "exec" && values.fork !== undefined) return "--fork can only be used with exec.";
  if (command !== "acp" && (values.listen !== undefined || values["print-token"] === true)) {
    return "--listen and --print-token can only be used with acp.";
  }
  if (values.verbatim === true && command !== "exec" && values.prompt === undefined) {
    return "--verbatim can only be used with exec or --prompt.";
  }
  if (values.verbatim === true && (values.attach?.length ?? 0) > 0) {
    return "--verbatim delivers the prompt as written and cannot be combined with --attach.";
  }
  if (values.restricted === true && values.enable?.includes("mcp")) {
    return RESTRICTED_MODE_ENABLE_MCP_ERROR;
  }
  if ((command === "exec" || command === "review") && values.prompt !== undefined) {
    return `${command} cannot be combined with --prompt.`;
  }
  if ((command === "exec" || command === "review") && values.target !== undefined) {
    return `${command} cannot be combined with --target.`;
  }
  return undefined;
};

/** Commands whose runs take `--model` / `--agent-profile` like `--prompt` does. */
export const isHeadlessRunCommand = (command: string): boolean =>
  command === "exec" || command === "review";
