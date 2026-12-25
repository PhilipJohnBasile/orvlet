// Grep uses the Host's rg when configured, then the first-party helper, then the JavaScript fallback.
// Keep helper discovery relative to the running agent, even when the user opens a different checkout.
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getRuntimeToolRuntime } from "@orvlet/shared";
import type { RipgrepBufferedResult } from "./text-search-types.js";
import { RipgrepTimeoutFailure, createAbortError } from "./fs-errors.js";

/** Find the signed desktop tool or the source checkout's helper without consulting the workspace. */
export async function resolveFirstPartyNativeSearchBinary(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  modulePath = fileURLToPath(import.meta.url),
): Promise<string | undefined> {
  if (platform !== "darwin" || !isAbsolute(modulePath)) return undefined;
  if (env["ORVLET_NATIVE_RIPGREP"]?.trim().toLowerCase() === "off") return undefined;
  const directory = dirname(modulePath);
  const parent = dirname(directory);
  let tools: string;
  if (modulePath.endsWith("/Contents/Resources/orvlet/orvlet.cjs")) {
    tools = resolve(parent, "tools");
  } else if (modulePath.endsWith("/bundled-agents/darwin-arm64/orvlet/orvlet.cjs")) {
    tools = resolve(directory, "../../../bundled-tools/darwin-arm64");
  } else if (
    modulePath.endsWith("/apps/orvlet-cli/packages/adapters/src/fs/native-ripgrep.ts") ||
    modulePath.endsWith("/apps/orvlet-cli/packages/adapters/dist/fs/native-ripgrep.js")
  ) {
    tools = resolve(directory, "../../../../../../packages/desktop/bundled-tools/darwin-arm64");
  } else {
    return undefined;
  }
  const folder = resolve(tools, "orvlet-search");
  const candidate = resolve(folder, "orvlet-search");
  try {
    if (!(await lstat(tools)).isDirectory() || !(await lstat(folder)).isDirectory()) return undefined;
    if (!(await lstat(candidate)).isFile()) return undefined;
    await access(candidate, constants.X_OK);
    return candidate;
  } catch {
    return undefined;
  }
}

/** The bundled native ripgrep named in the environment, when it is an executable file; otherwise undefined. */
export function resolveNativeRipgrepBinary(env: Record<string, string | undefined> = process.env): string | undefined {
  if (env["ORVLET_NATIVE_RIPGREP"]?.trim().toLowerCase() === "off") return undefined;
  const candidate = env[getRuntimeToolRuntime("ripgrep").binaryEnvVar]?.trim();
  if (!candidate || !isAbsolute(candidate)) return undefined;
  try {
    if (!statSync(candidate).isFile()) return undefined;
    accessSync(candidate, constants.X_OK);
    return candidate;
  } catch {
    return undefined;
  }
}

/** Raised when the binary cannot start, so the caller can search with the first-party fallback instead. */
export class NativeRipgrepUnavailable extends Error {
  constructor(cause: unknown) {
    super(`The native ripgrep could not start: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "NativeRipgrepUnavailable";
  }
}

export function runNativeRipgrep(
  binary: string,
  args: readonly string[],
  cwd: string,
  options: { signal?: AbortSignal; timeoutMs: number },
): Promise<RipgrepBufferedResult> {
  if (options.signal?.aborted) return Promise.reject(createAbortError("ripgrep search was cancelled before it started"));
  return new Promise<RipgrepBufferedResult>((resolve, reject) => {
    // Keep ambient search configuration such as RIPGREP_CONFIG_PATH out of the child.
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(binary, [...args], { cwd, env: {}, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      // spawn throws at once for a file the system cannot execute (ENOEXEC).
      reject(new NativeRipgrepUnavailable(error));
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const finish = (settler: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      settler();
    };
    const onAbort = (): void => {
      child.kill("SIGKILL");
      finish(() => reject(createAbortError("ripgrep search was cancelled")));
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new RipgrepTimeoutFailure(options.timeoutMs)));
    }, options.timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", (error) => finish(() => reject(new NativeRipgrepUnavailable(error))));
    child.once("close", (code) =>
      finish(() =>
        resolve({ code: code ?? 2, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") }),
      ),
    );
  });
}
