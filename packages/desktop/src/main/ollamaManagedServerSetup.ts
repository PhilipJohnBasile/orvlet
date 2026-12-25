/**
 * Setup for the Ollama server Orvlet starts (specs/ollama-server-limits-row-626.md): which
 * `ollama` to run, the environment it gets, and the loopback checks of its port.
 */
import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { delimiter, join } from "node:path";
import { OLLAMA_SERVER_LIMIT_FIELDS, type OllamaServerLimits } from "@orvlet/shared/ollama-managed-server";

export const PORT_CHECK_TIMEOUT_MS = 1_500;
/** A login-shell capture this recent still counts as fresh (a Start right after a Refresh reuses it). */
export const LOGIN_SHELL_FRESH_WINDOW_MS = 5_000;

/** Variables the server inherits besides `OLLAMA_*`; nothing of Electron's or Orvlet's own. */
const INHERITED_ENV_KEYS = [
  "HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
] as const;
const ORVLET_SET_ENV_KEYS = new Set<string>(["OLLAMA_HOST", ...OLLAMA_SERVER_LIMIT_FIELDS.map((field) => field.env)]);

/** The first executable `ollama` in PATH, Homebrew's and /usr/local's bin, then the Ollama app. */
export async function resolveOllamaExecutable(
  environment: NodeJS.ProcessEnv,
  homeDirectory: string,
  isExecutable: (path: string) => Promise<boolean> = defaultIsExecutable,
): Promise<string | undefined> {
  const fromPath = (environment.PATH ?? "").split(delimiter).filter((directory) => directory.startsWith("/"));
  const candidates = [
    ...fromPath.map((directory) => join(directory, "ollama")),
    "/opt/homebrew/bin/ollama",
    "/usr/local/bin/ollama",
    "/Applications/Ollama.app/Contents/Resources/ollama",
    join(homeDirectory, "Applications", "Ollama.app", "Contents", "Resources", "ollama"),
  ];
  for (const candidate of new Set(candidates)) if (await isExecutable(candidate)) return candidate;
  return undefined;
}

/** The server's environment: allowlisted variables, the user's other OLLAMA_* values, Orvlet's host and limits. */
export function buildOllamaServerEnvironment(
  environment: NodeJS.ProcessEnv,
  limits: OllamaServerLimits,
  options: { host: string; port: number; homeDirectory: string },
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const key of INHERITED_ENV_KEYS) if (environment[key] !== undefined) result[key] = environment[key];
  for (const [key, value] of Object.entries(environment)) {
    if (key.startsWith("OLLAMA_") && value !== undefined && !ORVLET_SET_ENV_KEYS.has(key)) result[key] = value;
  }
  result.HOME ??= options.homeDirectory;
  result.OLLAMA_HOST = `${options.host}:${options.port}`;
  for (const field of OLLAMA_SERVER_LIMIT_FIELDS) {
    const value = limits[field.key];
    if (value !== undefined) result[field.env] = String(value);
  }
  return result;
}

async function defaultIsExecutable(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** True when something accepts TCP connections on the port; only a refused connection means free. */
export function portAnswers(host: string, port: number, timeoutMs = PORT_CHECK_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (answered: boolean) => {
      socket.destroy();
      resolve(answered);
    };
    socket.setTimeout(timeoutMs, () => done(true));
    socket.once("connect", () => done(true));
    socket.once("error", (error: NodeJS.ErrnoException) => done(error.code !== "ECONNREFUSED"));
  });
}

/** Ollama's version from `GET /api/version`, or undefined when nothing (or not Ollama) answers. */
export async function readVersion(fetchImpl: typeof fetch, origin: string, timeoutMs: number): Promise<string | undefined> {
  try {
    const response = await fetchImpl(`${origin}/api/version`, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null && typeof (body as { version?: unknown }).version === "string"
      ? (body as { version: string }).version
      : undefined;
  } catch {
    return undefined;
  }
}

export type EnvironmentReader = (request?: { fresh: boolean }) => Promise<NodeJS.ProcessEnv>;

/**
 * The user's environment as `ollama serve` in Terminal would see it: the login shell's variables
 * over Main's own. The capture spawns the user's login shell, so it is kept between plain status
 * reads; Start and Refresh ask for a fresh one (a capture from the last
 * {@link LOGIN_SHELL_FRESH_WINDOW_MS} counts), so edits to shell files are picked up without
 * restarting Orvlet. A failed capture falls back to Main's environment and is not kept, and reads
 * at the same time share one capture.
 */
export function createLoginShellEnvironmentReader(options: {
  capture: () => Promise<Readonly<Record<string, string>> | null>;
  base: () => NodeJS.ProcessEnv;
  now?: () => number;
}): EnvironmentReader {
  const now = options.now ?? Date.now;
  let last: { readonly at: number; readonly snapshot: Promise<Readonly<Record<string, string>> | null> } | null = null;
  return async (request) => {
    let entry = last;
    if (entry === null || (request?.fresh === true && now() - entry.at >= LOGIN_SHELL_FRESH_WINDOW_MS)) {
      const created = { at: now(), snapshot: options.capture().catch(() => null) };
      last = entry = created;
      void created.snapshot.then((snapshot) => {
        if (snapshot === null && last === created) last = null;
      });
    }
    const snapshot = await entry.snapshot;
    return { ...options.base(), ...snapshot };
  };
}
