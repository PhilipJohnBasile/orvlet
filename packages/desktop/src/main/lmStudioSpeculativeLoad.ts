import { execFile as nodeExecFile, type ChildProcess, spawn, type SpawnOptions } from "node:child_process";
import { access } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { delimiter, join } from "node:path";
import { homedir } from "node:os";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import {
  lmStudioCliLoadRequestSchema,
  type LmStudioCliLoadRequest,
  type LmStudioSpeculativeLoadRequest,
} from "@orvlet/shared/lmStudioSpeculativeLoad";
import { buildLmStudioCliLoadArgs, lmStudioCliHost } from "./lmStudioSpeculativeLoadArgs.js";

const MODEL_LIST_TIMEOUT_MS = 10_000;
const SERVER_STATUS_TIMEOUT_MS = 15_000;
export const LM_STUDIO_CLI_LOAD_TIMEOUT_MS = 30 * 60_000;
const CHILD_ENV_KEYS = [
  "APPDATA",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LOCALAPPDATA",
  "SystemRoot",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "WINDIR",
] as const;

export interface LmStudioCliLoadDependencies {
  readonly fetchImpl?: typeof fetch;
  readonly homeDirectory?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly resolveExecutable?: (environment: NodeJS.ProcessEnv) => Promise<string>;
  /** Runs a read-only `lms` command (`server status --json`, `ls --json --llm`) and returns stdout. */
  readonly readStatus?: (
    executable: string,
    args: readonly string[],
    environment: NodeJS.ProcessEnv,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<string>;
  readonly spawnProcess?: typeof spawn;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/**
 * Main-owned path for every LM Studio CLI load. The read-only local checks are credential-free;
 * only exact model keys already returned by this server reach `lms`.
 */
export async function loadLmStudioCliModel(
  untrustedRequest: LmStudioCliLoadRequest,
  dependencies: LmStudioCliLoadDependencies = {},
): Promise<void> {
  const request = lmStudioCliLoadRequestSchema.parse(untrustedRequest);
  // Validate all user values before resolving or invoking the native command.
  buildLmStudioCliLoadArgs(request);
  const host = lmStudioCliHost(request.baseUrl);
  const homeDirectory = dependencies.homeDirectory ?? homedir();
  const environment = sanitizedChildEnvironment(dependencies.environment ?? process.env, homeDirectory);
  const executable = await (dependencies.resolveExecutable ?? resolveLmStudioCli)(environment);

  const statusText = await (dependencies.readStatus ?? readLmStudioServerStatus)(
    executable,
    ["server", "status", "--json"],
    environment,
    SERVER_STATUS_TIMEOUT_MS,
    dependencies.signal,
  ).catch(() => {
    throw new Error("Could not verify the local LM Studio server. The selected settings were not applied.");
  });
  if (!isDefaultServerStatus(statusText)) {
    throw new Error("LM Studio's local server is not running on port 1234. The selected settings were not applied.");
  }

  const endpoint = new URL("api/v1/models", `${host}/`);
  const modelEntries = await readLmStudioModelKeys(dependencies.fetchImpl ?? globalThis.fetch, endpoint);
  const mainModel = resolveModelKey(request.model, modelEntries, "Main model");
  const draftModel = request.speculative?.mode === "simple"
    ? resolveModelKey(request.speculative.draftModel, modelEntries, "Draft model")
    : undefined;
  if (draftModel && draftModel === mainModel) throw new Error("Choose a different model for Draft Simple.");

  const modelPath = await readLocalModelPath(
    dependencies.readStatus ?? readLmStudioServerStatus,
    executable,
    environment,
    mainModel,
    dependencies.signal,
  );
  const args = buildLmStudioCliLoadArgs(
    {
      ...request,
      model: mainModel,
      ...(draftModel && request.speculative?.mode === "simple"
        ? { speculative: { ...request.speculative, draftModel } }
        : {}),
    },
    modelPath,
  );
  await runLmStudioCli(executable, args, {
    environment,
    ...(dependencies.spawnProcess ? { spawnProcess: dependencies.spawnProcess } : {}),
    ...(dependencies.timeoutMs === undefined ? {} : { timeoutMs: dependencies.timeoutMs }),
    ...(dependencies.signal ? { signal: dependencies.signal } : {}),
  });
}

/** Compatibility wrapper for the row-661 caller; it shares the generic Main-owned CLI path. */
export function loadLmStudioSpeculativeModel(
  request: LmStudioSpeculativeLoadRequest,
  dependencies: LmStudioCliLoadDependencies = {},
): Promise<void> {
  return loadLmStudioCliModel(request, dependencies);
}

async function readLmStudioModelKeys(fetchImpl: typeof fetch, endpoint: URL): Promise<readonly LmStudioModelEntry[]> {
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS),
    });
  } catch {
    throw new Error("Could not read LM Studio's local model list. Check that LM Studio is running.");
  }
  if (!response.ok) throw new Error(`LM Studio did not list local models (HTTP ${response.status}).`);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error("LM Studio returned an invalid local model list.");
  }
  if (!isRecord(body) || !Array.isArray(body.models)) throw new Error("LM Studio returned an invalid local model list.");
  return body.models.flatMap((entry): LmStudioModelEntry[] => {
    if (!isRecord(entry) || entry.type !== "llm" || typeof entry.key !== "string" || !entry.key.trim()) return [];
    const ids = Array.isArray(entry.loaded_instances)
      ? entry.loaded_instances.flatMap((instance) =>
          isRecord(instance) && typeof instance.id === "string" && instance.id.trim() ? [instance.id] : [],
        )
      : [];
    return [{ key: entry.key, loadedIds: ids }];
  });
}

interface LmStudioModelEntry {
  readonly key: string;
  readonly loadedIds: readonly string[];
}

/**
 * The exact on-disk path of `modelKey` on this Mac, from the CLI's own read-only model list
 * (`lms ls --json --llm`). `lms load --exact <path>` then loads that model without the CLI's
 * fuzzy key matching, which would otherwise wait at an interactive picker nobody can answer.
 */
async function readLocalModelPath(
  read: NonNullable<LmStudioCliLoadDependencies["readStatus"]>,
  executable: string,
  environment: NodeJS.ProcessEnv,
  modelKey: string,
  signal?: AbortSignal,
): Promise<string> {
  const text = await read(executable, ["ls", "--json", "--llm"], environment, MODEL_LIST_TIMEOUT_MS, signal).catch(() => {
    throw new Error("Could not list LM Studio's models with its CLI (lms). The selected settings were not applied.");
  });
  let listed: unknown;
  try {
    listed = JSON.parse(text);
  } catch {
    throw new Error("LM Studio's CLI returned an invalid model list. The selected settings were not applied.");
  }
  if (!Array.isArray(listed)) throw new Error("LM Studio's CLI returned an invalid model list. The selected settings were not applied.");
  const paths = new Set(
    listed.flatMap((entry) =>
      isRecord(entry) &&
      entry.type === "llm" &&
      entry.modelKey === modelKey &&
      entry.deviceIdentifier === null &&
      typeof entry.path === "string" &&
      entry.path.trim()
        ? [entry.path]
        : [],
    ),
  );
  if (paths.size === 0) throw new Error("Main model is not downloaded on this Mac according to LM Studio's CLI.");
  if (paths.size > 1) throw new Error("Main model has more than one local copy in LM Studio; load it in LM Studio instead.");
  return [...paths][0]!;
}

function resolveModelKey(reference: string, entries: readonly LmStudioModelEntry[], label: string): string {
  const matches = entries.filter(
    (entry) => entry.key === reference || entry.loadedIds.includes(reference) || entry.key.endsWith(`/${reference}`),
  );
  if (matches.length === 0) throw new Error(`${label} is not already present in LM Studio.`);
  if (matches.length > 1) throw new Error(`${label} matches more than one LM Studio model; use its full model key.`);
  return matches[0]!.key;
}

function sanitizedChildEnvironment(source: NodeJS.ProcessEnv, homeDirectory: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_KEYS) {
    const value = source[key];
    if (value !== undefined) environment[key] = value;
  }
  const userBin = join(homeDirectory, ".lmstudio", "bin");
  environment.PATH = [...new Set([userBin, ...(source.PATH ?? "").split(delimiter).filter(Boolean)])].join(delimiter);
  return environment;
}

async function resolveLmStudioCli(environment: NodeJS.ProcessEnv): Promise<string> {
  const directories = environment.PATH?.split(delimiter).filter(Boolean) ?? [];
  for (const directory of directories) {
    const candidate = join(directory, process.platform === "win32" ? "lms.exe" : "lms");
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Continue through the user's PATH entries and the standard LM Studio CLI directory.
    }
  }
  throw new Error("LM Studio's CLI (lms) was not found. Install it through LM Studio, then try again.");
}

function readLmStudioServerStatus(
  executable: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("The LM Studio load was cancelled because its window closed."));
      return;
    }
    const child = nodeExecFile(
      executable,
      [...args],
      { env: environment, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8", windowsHide: true },
      (error, stdout) => {
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(String(stdout ?? ""));
      },
    );
    const abort = () => child.kill("SIGTERM");
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function isDefaultServerStatus(text: string): boolean {
  try {
    const status: unknown = JSON.parse(text);
    return isRecord(status) && status.running === true && status.port === 1234;
  } catch {
    return false;
  }
}

export function runLmStudioCli(
  executable: string,
  args: string[],
  options: {
    readonly environment: NodeJS.ProcessEnv;
    readonly spawnProcess?: typeof spawn;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<void> {
  const childSpawn = options.spawnProcess ?? spawn;
  const timeoutMs = options.timeoutMs ?? LM_STUDIO_CLI_LOAD_TIMEOUT_MS;
  if (options.signal?.aborted) return Promise.reject(new Error("The LM Studio load was cancelled because its window closed."));
  const launch = wrapWithParentDeathWatchdog(executable, args, { platform: process.platform });
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = childSpawn(launch.file, [...launch.args], {
        shell: false,
        windowsHide: true,
        detached: launch.wrapped,
        stdio: withParentDeathWatchdogStdio("ignore") as SpawnOptions["stdio"],
        env: options.environment,
      } satisfies SpawnOptions);
    } catch {
      reject(new Error("Could not start LM Studio's CLI. Ensure lms is installed and available to Orvlet."));
      return;
    }
    if (launch.wrapped) attachParentDeathWatchdog(child);

    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    const stop = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // The process may already have exited.
      }
    };
    const onAbort = () => {
      stop();
      finish(new Error("The LM Studio load was cancelled because its window closed."));
    };
    const timer = setTimeout(() => {
      stop();
      finish(new Error("LM Studio did not finish loading the model within 30 minutes. Check LM Studio before retrying."));
    }, timeoutMs);
    timer.unref?.();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.once("error", () => finish(new Error("Could not start LM Studio's CLI. Ensure lms is installed and available to Orvlet.")));
    child.once("close", (code, signal) => {
      if (code === 0) finish();
      else finish(new Error(`LM Studio CLI failed to load this configuration${code === null ? ` (signal ${signal ?? "unknown"})` : ` (exit code ${code})`}. Open LM Studio for details.`));
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
