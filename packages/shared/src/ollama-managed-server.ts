/**
 * The Ollama server that Orvlet starts on the user's click with chosen concurrency limits
 * (specs/ollama-server-limits-row-626.md). Electron Main owns the process; this module holds the
 * validated request, the status Main reports and the pure helpers both sides use.
 */
import { z } from "zod";

export const OLLAMA_MANAGED_SERVER_HOST = "127.0.0.1";
export const OLLAMA_MANAGED_SERVER_PORT = 11434;
export const OLLAMA_MANAGED_SERVER_BASE_URL = `http://${OLLAMA_MANAGED_SERVER_HOST}:${OLLAMA_MANAGED_SERVER_PORT}`;

export type OllamaServerLimitKey = "numParallel" | "maxLoadedModels" | "maxQueue";

export interface OllamaServerLimitField {
  readonly key: OllamaServerLimitKey;
  readonly env: "OLLAMA_NUM_PARALLEL" | "OLLAMA_MAX_LOADED_MODELS" | "OLLAMA_MAX_QUEUE";
  readonly label: string;
  readonly description: string;
  readonly min: number;
  readonly max: number;
}

/** The three limits Ollama reads only from its environment at startup. */
export const OLLAMA_SERVER_LIMIT_FIELDS: readonly OllamaServerLimitField[] = [
  {
    key: "numParallel",
    env: "OLLAMA_NUM_PARALLEL",
    label: "Parallel requests per model",
    description: "How many requests each loaded model serves at the same time.",
    min: 1,
    max: 64,
  },
  {
    key: "maxLoadedModels",
    env: "OLLAMA_MAX_LOADED_MODELS",
    label: "Loaded models",
    description: "How many models may stay loaded at once, if they fit in memory.",
    min: 1,
    max: 32,
  },
  {
    key: "maxQueue",
    env: "OLLAMA_MAX_QUEUE",
    label: "Queued requests",
    description: "How many requests Ollama queues while busy before it answers 503.",
    min: 1,
    max: 100_000,
  },
];

const limit = (min: number, max: number) => z.number().int().min(min).max(max).optional();

export const ollamaServerLimitsSchema = z.strictObject({
  numParallel: limit(1, 64),
  maxLoadedModels: limit(1, 32),
  maxQueue: limit(1, 100_000),
});
export type OllamaServerLimits = z.infer<typeof ollamaServerLimitsSchema>;

export const ollamaServerStartRequestSchema = z.strictObject({
  limits: ollamaServerLimitsSchema,
  /** Change limits: stop Orvlet's own running server first. Never stops a server Orvlet did not start. */
  replaceRunning: z.boolean().optional(),
});
export type OllamaServerStartRequest = z.infer<typeof ollamaServerStartRequestSchema>;

export const ollamaServerStatusRequestSchema = z.strictObject({
  /** Refresh on the page: read the user's login-shell environment again (executable lookup, pre-fill). */
  refreshEnvironment: z.boolean().optional(),
});
export type OllamaServerStatusRequest = z.infer<typeof ollamaServerStatusRequestSchema>;

export type OllamaManagedServerState = "stopped" | "starting" | "running" | "stopping" | "failed";

/** Values exactly as Ollama printed them at startup; 0 means Ollama chooses. */
export type OllamaReportedLimits = { readonly [K in OllamaServerLimitKey]?: number };

export interface OllamaManagedServerStatus {
  readonly state: OllamaManagedServerState;
  /** Where the server listens (always Ollama's default loopback address). */
  readonly baseUrl: string;
  /** The `ollama` executable Orvlet would run; absent when none is installed. */
  readonly executablePath?: string;
  /** Limits Orvlet passed to the current or last server it started in this session. */
  readonly limits?: OllamaServerLimits;
  /** The values Ollama reported in its startup "server config" line, when it printed one. */
  readonly reported?: OllamaReportedLimits;
  /** These variables in the user's environment, offered as the dialog's defaults. */
  readonly inherited: OllamaServerLimits;
  readonly version?: string;
  readonly pid?: number;
  readonly startedAt?: string;
  /** Why the server is not running (a failed start or an unexpected exit), in plain English. */
  readonly message?: string;
  /**
   * Ollama's last output lines, kept in memory and present only after a failure. Its startup
   * configuration line (proxy URLs, the models folder) is never kept, and credentials inside any
   * URL are hidden (`redactUrlCredentials`).
   */
  readonly logTail?: readonly string[];
}

/** Stands in for Ollama's startup configuration line in the output kept for a failure. */
export const OLLAMA_CONFIG_LINE_PLACEHOLDER = "(Ollama's configuration line is not shown)";

/** Hides the user name and password of every URL in a line (`http://user:pass@host` → `http://***@host`). */
export function redactUrlCredentials(line: string): string {
  return line.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@"]+@/giu, "$1***@");
}

/** One `OLLAMA_*` value as Ollama's startup line or an environment holds it. */
function readWholeNumber(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d{1,9}$/.test(value.trim())) return undefined;
  return Number(value.trim());
}

/**
 * Reads the three limits from Ollama's startup line
 * `level=INFO … msg="server config" env="map[… OLLAMA_NUM_PARALLEL:4 …]"`. Returns undefined for
 * any other line. That line also lists the proxy variables and the models folder, so Main keeps
 * only these three values and replaces the line with {@link OLLAMA_CONFIG_LINE_PLACEHOLDER}.
 */
export function parseOllamaServerConfigLine(line: string): OllamaReportedLimits | undefined {
  if (!line.includes('msg="server config"') || !line.includes("env=")) return undefined;
  const reported: { -readonly [K in OllamaServerLimitKey]?: number } = {};
  for (const field of OLLAMA_SERVER_LIMIT_FIELDS) {
    const match = new RegExp(`(?:^|[\\s\\[])${field.env}:(\\d+)(?=[\\s\\]"]|$)`).exec(line);
    const value = readWholeNumber(match?.[1]);
    if (value !== undefined) reported[field.key] = value;
  }
  return reported;
}

/** The limit variables already set in an environment, ignoring values the dialog would refuse. */
export function readOllamaLimitsFromEnvironment(environment: Readonly<Record<string, string | undefined>>): OllamaServerLimits {
  const limits: { -readonly [K in OllamaServerLimitKey]?: number } = {};
  for (const field of OLLAMA_SERVER_LIMIT_FIELDS) {
    const value = readWholeNumber(environment[field.env]);
    if (value !== undefined && value >= field.min && value <= field.max) limits[field.key] = value;
  }
  return limits;
}

/** Whether a provider base URL reaches the loopback address Orvlet's Ollama server listens on. */
export function isOllamaManagedServerBaseUrl(baseUrl: string | null | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl.trim());
    return (
      url.protocol === "http:" &&
      (url.hostname === OLLAMA_MANAGED_SERVER_HOST || url.hostname === "localhost") &&
      url.port === String(OLLAMA_MANAGED_SERVER_PORT)
    );
  } catch {
    return false;
  }
}

export interface ManagedOllamaParallelReading {
  readonly slots?: number;
  readonly message: string;
}

/**
 * Read from server for a provider on Orvlet's own running Ollama server: the parallel limit
 * Ollama reported at startup, else the one Orvlet passed. Undefined when the provider does not
 * use that server or it is not running, so the caller asks the Host as before.
 */
export function readManagedOllamaParallelSlots(
  status: OllamaManagedServerStatus | null | undefined,
  baseUrl: string | null | undefined,
): ManagedOllamaParallelReading | undefined {
  if (!status || status.state !== "running" || !isOllamaManagedServerBaseUrl(baseUrl)) return undefined;
  const reported = status.reported?.numParallel;
  const slots = managedOllamaParallelLimit(status);
  if (slots === undefined) {
    return {
      message:
        reported === 0
          ? "Orvlet started this Ollama server without OLLAMA_NUM_PARALLEL, and Ollama chooses the value itself. Enter the limit manually, or use Change limits in Settings → Local models."
          : "Orvlet started this Ollama server without OLLAMA_NUM_PARALLEL, and Ollama did not report its value. Enter the limit manually, or use Change limits in Settings → Local models.",
    };
  }
  const source = reported !== undefined ? "Ollama reports" : "Orvlet started this Ollama server with";
  return {
    slots,
    message: `${source} OLLAMA_NUM_PARALLEL=${slots} (requests each loaded model serves at once).`,
  };
}

/**
 * The parallel limit of Orvlet's running Ollama server: the value Ollama reported at startup, else
 * the one Orvlet passed. Undefined when it is not running, Ollama chooses the value (reported 0) or
 * neither is known.
 */
export function managedOllamaParallelLimit(status: OllamaManagedServerStatus | null | undefined): number | undefined {
  if (!status || status.state !== "running") return undefined;
  const reported = status.reported?.numParallel;
  if (reported !== undefined) return reported > 0 ? reported : undefined;
  return status.limits?.numParallel;
}

/**
 * A provider's saved Parallel requests that is higher than the parallel limit of Orvlet's running
 * Ollama server it uses, for example after Change limits lowered OLLAMA_NUM_PARALLEL. Requests
 * beyond Ollama's limit then wait in Ollama's queue instead of in Orvlet.
 */
export function staleOllamaParallelCap(
  status: OllamaManagedServerStatus | null | undefined,
  baseUrl: string | null | undefined,
  savedLimit: number | null | undefined,
): { readonly saved: number; readonly serverLimit: number } | undefined {
  if (savedLimit === null || savedLimit === undefined || !isOllamaManagedServerBaseUrl(baseUrl)) return undefined;
  const serverLimit = managedOllamaParallelLimit(status);
  return serverLimit !== undefined && savedLimit > serverLimit ? { saved: savedLimit, serverLimit } : undefined;
}
