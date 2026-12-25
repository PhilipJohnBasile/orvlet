import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { ensurePrivateDirectory } from "@orvlet/shared/windows-acl";
import type { PersistentTerminalHostConfig } from "@orvlet/services/node";
import { getAppConfigDir } from "@orvlet/services/paths";
import {
  TERMINAL_HOST_ARGV_MARKER,
  resolveTerminalHostDir,
} from "@orvlet/services/terminal-host";
import {
  materializeBundledOrvletBuiltinProviderConfig,
  readBundledOrvletBuiltinProviderConfig,
} from "./bundledOrvletBuiltinProviderConfig.js";
import { guardProcessOutputStreams } from "@orvlet/shared/stdio-stream-guard";
import { createHttpServer } from "./http.js";
import { resolveServerListenHost } from "./listenHost.js";
import {
  readServerAuthTokenLine,
  takeServerAuthToken,
  takeServerAuthTokenStdinFlag,
} from "./serverAuthToken.js";

/** Explicit environment marker passed by OrvletMac when launching its authenticated loopback Host. */
export const ORVLET_MAC_NATIVE_HOST_ENV = "ORVLET_MAC_NATIVE_HOST";
const TERMINAL_HOST_DIR_ENV = "ORVLET_TERMINAL_HOST_DIR";
const TERMINAL_HOST_SOCKET_NAME = "host.sock";
/** macOS sockaddr_un.sun_path holds 104 bytes including the NUL terminator. */
const MACOS_UNIX_SOCKET_MAX_BYTES = 103;

export interface NativeMacPersistentTerminalHostInput {
  /** Explicit flag overriding ORVLET_MAC_NATIVE_HOST when provided. */
  nativeMacHost?: boolean;
  /** Environment map used when nativeMacHost or storageRoot is not supplied explicitly. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Resolved HTTP listen host; must be exact IPv4 loopback "127.0.0.1". */
  listenHost: string;
  /** Non-empty authentication token required to admit native-Mac persistent terminals. */
  authToken?: string;
  /** Window storage root where the 0700 persistent terminal-host directory is placed. */
  storageRoot?: string;
  /** Script entry executed by the detached terminal host subprocess (defaults to this module). */
  terminalHostScriptPath?: string;
  /** Node executable used to spawn the detached terminal host (defaults to process.execPath). */
  nodeExecPath?: string;
  /** Optional tsx loader URL used when running directly from TypeScript source. */
  tsxLoaderUrl?: string;
  /** Optional additional environment variables for the detached terminal host launcher. */
  launcherEnv?: Record<string, string>;
  /** Optional terminal-host lifetime and session limits (used by tests). */
  limits?: PersistentTerminalHostConfig["limits"];
}

/** Reads ORVLET_MAC_NATIVE_HOST once and removes it from env so child processes never inherit it. */
export function takeNativeMacHostFlag(env: NodeJS.ProcessEnv = process.env): boolean {
  const enabled = env[ORVLET_MAC_NATIVE_HOST_ENV]?.trim() === "1";
  delete env[ORVLET_MAC_NATIVE_HOST_ENV];
  return enabled;
}

/** True when this module was spawned as the detached persistent terminal-host subprocess. */
export function isTerminalHostChildInvocation(
  argv: readonly string[] = process.argv,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return argv.includes(TERMINAL_HOST_ARGV_MARKER) && Boolean(env[TERMINAL_HOST_DIR_ENV]?.trim());
}

/**
 * Persistent terminal-host mode in entry-http is strictly limited to authenticated native-Mac
 * loopback Hosts bound to exact 127.0.0.1. Unauthenticated or non-loopback servers always fail closed.
 */
export function isAuthenticatedNativeMacLoopbackHost(input: {
  nativeMacHost?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  listenHost: string;
  authToken?: string;
}): boolean {
  const enabled =
    input.nativeMacHost !== undefined
      ? input.nativeMacHost
      : input.env?.[ORVLET_MAC_NATIVE_HOST_ENV]?.trim() === "1";
  if (!enabled) return false;
  if (!input.authToken?.trim()) return false;
  return input.listenHost.trim() === "127.0.0.1";
}

function fitsUnixSocketPath(dir: string): boolean {
  return Buffer.byteLength(join(dir, TERMINAL_HOST_SOCKET_NAME), "utf8") <= MACOS_UNIX_SOCKET_MAX_BYTES;
}

/**
 * Places the private 0700 terminal-host directory under the window's storage root while staying
 * within macOS's 103-byte Unix domain socket path limit.
 */
export function resolveNativeMacTerminalHostDir(storageRoot: string): string {
  const trimmed = storageRoot.trim();
  if (!trimmed || trimmed.includes("\0") || !isAbsolute(trimmed)) {
    throw new Error("The native Mac storage root must be a valid absolute path.");
  }
  const normalizedRoot = resolvePath(trimmed);
  const preferred = join(normalizedRoot, "terminal-host");
  if (fitsUnixSocketPath(preferred)) return preferred;
  const compact = join(normalizedRoot, "th");
  if (fitsUnixSocketPath(compact)) return compact;
  return resolveTerminalHostDir(normalizedRoot);
}

/** Creates the terminal-host folder privately (POSIX 0700 or Windows NTFS ACL hardened + audited). */
export async function ensurePrivateTerminalHostDirectory(dir: string): Promise<void> {
  await ensurePrivateDirectory(dir, { hardenWindows: true });
}

function resolveTsxLoaderUrl(): string {
  // Keep the package name dynamic so production ESM bundling does not resolve devDependency "tsx".
  const loaderSpecifier = "tsx";
  return import.meta.resolve(loaderSpecifier);
}

function resolveDefaultTerminalHostScriptPath(): string {
  const selfPath = fileURLToPath(import.meta.url);
  if (selfPath.endsWith(".ts") || selfPath.endsWith(".mts")) {
    try {
      // Keep the package specifier dynamic so production ESM bundling stays self-contained in entry-http.js.
      const hostEntrySpecifier = "@orvlet/services/terminal-host";
      const resolved = fileURLToPath(import.meta.resolve(hostEntrySpecifier));
      if (existsSync(resolved)) return resolved;
    } catch {
      // Fall back to self-dispatch below.
    }
  }
  const siblingHostBundle = join(dirname(selfPath), "terminalHost.js");
  if (existsSync(siblingHostBundle)) return siblingHostBundle;
  return selfPath;
}

function resolveStorageRootFromEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
): string {
  const explicitStorageDir = env?.["ORVLET_STORAGE_DIR"]?.trim();
  if (explicitStorageDir) return explicitStorageDir;
  const dataBaseDir = env?.["ORVLET_DATA_BASE_DIR"]?.trim();
  if (dataBaseDir) return join(dataBaseDir, ".orvlet");
  return dirname(getAppConfigDir());
}

/**
 * Resolves the persistent terminal-host configuration for authenticated native-Mac loopback Host mode.
 * Returns undefined for ordinary web servers, unauthenticated servers, and non-loopback listeners.
 */
export function resolveNativeMacPersistentTerminalHostConfig(
  input: NativeMacPersistentTerminalHostInput,
): PersistentTerminalHostConfig | undefined {
  if (!isAuthenticatedNativeMacLoopbackHost(input)) {
    return undefined;
  }
  const storageRoot = input.storageRoot?.trim() || resolveStorageRootFromEnv(input.env);
  if (!storageRoot || storageRoot.includes("\0") || !isAbsolute(storageRoot)) {
    return undefined;
  }
  const scriptPath = input.terminalHostScriptPath ?? resolveDefaultTerminalHostScriptPath();
  if (!existsSync(scriptPath)) {
    return undefined;
  }
  const dir = resolveNativeMacTerminalHostDir(storageRoot);
  const command = input.nodeExecPath ?? process.execPath;
  const isTypeScript = scriptPath.endsWith(".ts") || scriptPath.endsWith(".mts");
  const args = isTypeScript
    ? ["--import", input.tsxLoaderUrl ?? resolveTsxLoaderUrl(), scriptPath, TERMINAL_HOST_ARGV_MARKER]
    : [scriptPath, TERMINAL_HOST_ARGV_MARKER];
  return {
    dir,
    launcher: {
      command,
      args,
      ...(input.launcherEnv ? { env: { ...input.launcherEnv } } : {}),
    },
    ...(input.limits ? { limits: input.limits } : {}),
  };
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolvePath(path);
  }
}

function shouldAutoStartHttpEntry(): boolean {
  if (isTerminalHostChildInvocation(process.argv, process.env)) {
    return false;
  }
  const invoked = process.argv[1];
  if (!invoked) {
    // Allow `--eval "await import(entry)"` harnesses to run the entry directly.
    return true;
  }
  return canonicalPath(invoked) === canonicalPath(fileURLToPath(import.meta.url));
}

async function main(options: {
  authTokenFromEnv?: string;
  authTokenOnStdin: boolean;
  nativeMacHostRequested: boolean;
}): Promise<void> {
  // The first line from `orvlet --web` or `OrvletMac` is the token and, after a space, a one-time login code.
  const [authToken, oneTimeLoginCode] = options.authTokenOnStdin
    ? (await readServerAuthTokenLine(process.stdin)).split(" ")
    : [options.authTokenFromEnv, undefined];
  const port = Number(process.env["PORT"]?.trim() || "3030");
  // Loopback unless ORVLET_SERVER_HOST (or HOST) explicitly names another address.
  const { host } = resolveServerListenHost(process.env);
  const staticRoot = process.env["ORVLET_WEB_STATIC_ROOT"]?.trim() || undefined;

  // Bind HTTP and announce readiness immediately; defer heavy @orvlet/services/node initialization
  // until after the first static requests (/?login=<code>, index.html, /assets/*) flush, or
  // immediately when the first WebSocket upgrades (MAC-20 / MAC-22).
  let pendingServices: Promise<import("@orvlet/services").ServiceCollection> | null = null;
  const loadLocalServices = (): Promise<import("@orvlet/services").ServiceCollection> => {
    if (pendingServices) return pendingServices;
    pendingServices = (async () => {
      let terminalHost = resolveNativeMacPersistentTerminalHostConfig({
        nativeMacHost: options.nativeMacHostRequested,
        env: process.env,
        listenHost: host,
        authToken,
      });
      if (terminalHost) {
        try {
          await ensurePrivateTerminalHostDirectory(terminalHost.dir);
        } catch (error: unknown) {
          console.warn(
            "[orvlet-server:http] persistent terminal host unavailable:",
            error instanceof Error ? error.message : String(error),
          );
          terminalHost = undefined;
        }
      }
      const [orvletBuiltinProviderConfigFilePath, { createLocalServices }] = await Promise.all([
        materializeBundledOrvletBuiltinProviderConfig({
          environmentConfigRoot: getAppConfigDir(),
          content: readBundledOrvletBuiltinProviderConfig(),
        }),
        import("@orvlet/services/node"),
      ]);
      return createLocalServices({
        orvletBuiltinProviderConfigFilePath,
        providerProvisioningTargetEnabled: Boolean(authToken),
        ...(terminalHost ? { terminalHost } : {}),
      });
    })();
    void pendingServices.catch((error: unknown) => {
      console.error("[orvlet-server:http] background local services initialization failed", error);
    });
    return pendingServices;
  };

  createHttpServer(loadLocalServices, Number.isNaN(port) ? 3030 : port, {
    host,
    ...(staticRoot ? { staticRoot, spaFallback: true } : {}),
    ...(authToken ? { authToken, authRequired: true, ...(oneTimeLoginCode ? { oneTimeLoginCode } : {}) } : {}),
  });

  // Warm local services shortly after HTTP listen so WebSocket RPC is ready as React mounts.
  setTimeout(() => {
    void loadLocalServices();
  }, 60).unref();
}

if (shouldAutoStartHttpEntry()) {
  // Log output must not crash the server when the terminal or supervisor closes its pipes.
  guardProcessOutputStreams({ stdout: process.stdout, stderr: process.stderr });

  // Read once and remove before anything can start a child process (specs/standalone-desktop.md).
  // `orvlet --web` and `OrvletMac` send the token on standard input instead of the environment.
  const authTokenFromEnv = takeServerAuthToken();
  const authTokenOnStdin = takeServerAuthTokenStdinFlag();
  const nativeMacHostRequested = takeNativeMacHostFlag();

  void main({
    authTokenFromEnv,
    authTokenOnStdin,
    nativeMacHostRequested,
  }).catch((error: unknown) => {
    console.error("[orvlet-server:http] startup failed", error);
    process.exitCode = 1;
  });
}
