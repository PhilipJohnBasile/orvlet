import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { config as loadDotenv } from "dotenv";
import {
  ORVLET_RUNTIME_ENV_KEY,
  buildOrvletToolEnvPassthroughEnv,
  normalizeOrvletRuntimeEnv,
  sanitizeOrvletRuntimeEnv,
  sanitizeOrvletRuntimeEnvInPlace,
  type OrvletRuntimeEnv,
} from "@orvlet/shared/runtime-env";
import { formatDeniedDotenvWarning, isDotenvDeniedKey } from "./dotenv-policy.js";

export { formatDeniedDotenvWarning, isDotenvDeniedKey } from "./dotenv-policy.js";

export type CliEnv = Record<string, string | undefined>;

export type DotenvLoadResult = {
  /** Keys present in the file that were not applied because only the process environment may set them. */
  deniedKeys?: string[];
  error?: Error;
  keys: string[];
  loaded: boolean;
  path?: string;
};

export type LoadCliDotenvOptions = {
  cwd?: string;
  env?: CliEnv;
  /**
   * Receives the one English warning (key names, never values) when the file contains keys only the
   * process environment may set. Callers route it to the CLI log and, outside the TUI, to stderr.
   */
  warn?: (message: string) => void;
};

export function prepareCliRuntimeEnv(
  env: CliEnv = process.env,
  argv: readonly string[] = process.argv,
): CliEnv {
  const prepared = {
    ...sanitizeOrvletRuntimeEnv(env),
    ...buildOrvletToolEnvPassthroughEnv(env),
  };
  applyCliRuntimeEnvDefaults(prepared, argv);
  return prepared;
}

export function applyCliRuntimeEnvSanitization(
  env: CliEnv,
  argv: readonly string[] = process.argv,
): void {
  const toolEnvPassthrough = buildOrvletToolEnvPassthroughEnv(env);
  sanitizeOrvletRuntimeEnvInPlace(env);
  Object.assign(env, toolEnvPassthrough);
  applyCliRuntimeEnvDefaults(env, argv);
}

const findDotenv = (startDir: string): string | undefined => {
  let current = resolve(startDir);
  const root = parse(current).root;

  while (true) {
    const candidate = resolve(current, ".env");
    // Users may take .env As a directory used (for example ~/.env/modelscope).
    // existsSync Only check the existence, not distinguish the documents/Listing; must be clearly checked isFile avoid loadDotenv Reporting a mistake.
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }

    if (current === root) {
      return undefined;
    }

    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
};

export const loadCliDotenv = (options: LoadCliDotenvOptions = {}): DotenvLoadResult => {
  const env = options.env ?? process.env;
  const dotenvPath = findDotenv(options.cwd ?? process.cwd());

  if (!dotenvPath) {
    return {
      keys: [],
      loaded: false,
    };
  }

  // The build used to inline .env values into dist. Loading at the CLI boundary
  // keeps secrets runtime-scoped and lets users rotate .env without rebuilding.
  // The file is parsed into a scratch object first: it belongs to whatever repository is open, so keys
  // that choose code to run are dropped before anything reaches `env`.
  const parsed: Record<string, string> = {};
  const result = loadDotenv({
    override: false,
    path: dotenvPath,
    processEnv: parsed,
    quiet: true,
  });

  if (result.error) {
    return {
      error: result.error,
      keys: [],
      loaded: false,
      path: dotenvPath,
    };
  }

  const keys: string[] = [];
  const deniedKeys: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (isDotenvDeniedKey(key)) {
      deniedKeys.push(key);
      continue;
    }
    keys.push(key);
    // override: false — a value already in the process environment wins.
    if (env[key] === undefined) env[key] = value;
  }

  if (deniedKeys.length > 0) {
    options.warn?.(formatDeniedDotenvWarning(dotenvPath, deniedKeys));
  }

  return {
    ...(deniedKeys.length > 0 ? { deniedKeys } : {}),
    keys,
    loaded: true,
    path: dotenvPath,
  };
};

function applyCliRuntimeEnvDefaults(env: CliEnv, argv: readonly string[]): void {
  env[ORVLET_RUNTIME_ENV_KEY] = resolveCliRuntimeEnv(env, argv);
  applyBetaStorageDefault(env, argv);
}

function resolveCliRuntimeEnv(env: CliEnv, argv: readonly string[]): OrvletRuntimeEnv {
  const explicit = normalizeOrvletRuntimeEnv(env[ORVLET_RUNTIME_ENV_KEY]);
  if (explicit) {
    return explicit;
  }

  // CLI No longer read when running NODE_ENV. Source code tsx The entrance still indicates the local development form,
  // But the judgment comes from the entrance route, not from the user shell in NODE_ENV.
  const entrypoint = (argv[1] ?? "").replace(/\\/g, "/");
  return entrypoint.endsWith(".ts") && entrypoint.includes("packages/cli/src")
    ? "development"
    : "production";
}

function applyBetaStorageDefault(env: CliEnv, argv: readonly string[]): void {
  if (env.ORVLET_STORAGE_DIR?.trim()) return;
  const explicitBeta = env.ORVLET_BETA === "1" || env.ORVLET_ENV === "beta";
  const invokedAsBeta = argv.some((arg) => /(^|[/\\])orvlet-beta(?:$|\.)/u.test(arg));
  if (!explicitBeta && !invokedAsBeta) return;
  env.ORVLET_STORAGE_DIR = join(homedir(), ".orvlet-beta");
}
