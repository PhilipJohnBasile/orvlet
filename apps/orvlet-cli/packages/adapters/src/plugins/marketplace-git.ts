import { resolveHardenedGitBinary, runHardenedGit } from "@orvlet/shared/node/hardened-git";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { sanitizeOrvletRuntimeEnv } from "@orvlet/shared";
import { appendPluginSourceCleanupError, cleanupPluginSourceBestEffort, directoryExists, isRecord, PluginPathEscapeError, resolveContainedPath } from "./helpers.js";
import { applyNetworkEgressEnv } from "../network/subprocess-env.js";
import { resolveGitHubArchiveSource, shouldFallbackGitHubArchiveToGit } from "./github-archive-source.js";
import { createArchiveFetchError, createGitUnavailableError } from "./source-errors.js";
import type { ResolvedPluginSourceRoot } from "./marketplace-types.js";
import { GIT_CLONE_MAX_ATTEMPTS, GIT_COMMAND_TIMEOUT_MS, GIT_CLONE_RETRY_DELAY_MS } from "./marketplace-policy.js";
import { throwIfPluginOperationAborted, createPluginOperationCancelledError, tryParseUrl } from "./marketplace-values.js";

export function buildMarketplaceGitEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env = sanitizeOrvletRuntimeEnv(sourceEnv);
  // Marketplace installation starts a Git child process, which cannot rely only on the shell proxy inherited from the parent process.
  // Unify the Orvlet network environment here (HTTP(S)/NO_PROXY/CA) to avoid the install button hanging on a protocol timeout.
  return applyNetworkEgressEnv(env, { sourceEnv });
}

export async function resolveGitPluginSource(input: {
  path?: string;
  ref?: string;
  signal?: AbortSignal;
  sha?: string;
  url: string;
}): Promise<ResolvedPluginSourceRoot> {
  const dir = await clonePluginSource(input.url, input.ref, input.sha, input.signal);
  const cleanup = async (): Promise<void> => {
    await rm(dir, { force: true, recursive: true });
  };
  if (!input.path) return { cleanup, path: dir };
  throwIfPluginOperationAborted(input.signal);
  const contained = resolveContainedPath(dir, input.path);
  const subdir = contained.ok ? contained.path : null;
  if (!subdir || !directoryExists(subdir)) {
    const primaryError = subdir
      ? new Error(`Plugin source subdirectory does not exist: ${input.path}`)
      : new PluginPathEscapeError(input.path);
    const cleanupError = await cleanupPluginSourceBestEffort(cleanup);
    throw appendPluginSourceCleanupError(primaryError, cleanupError);
  }
  return { cleanup, path: subdir };
}

export async function resolveRepositoryPluginSource(input: {
  path?: string;
  ref?: string;
  signal?: AbortSignal;
  sha?: string;
  url: string;
}): Promise<ResolvedPluginSourceRoot> {
  try {
    return await resolveGitHubArchiveSource({
      path: input.path,
      pin: input.sha ?? input.ref,
      signal: input.signal,
      url: input.url,
    });
  } catch (error) {
    if (error instanceof PluginPathEscapeError) throw error;
    if (!shouldFallbackGitHubArchiveToGit(error)) {
      throw createArchiveFetchError(input.url, error);
    }
  }
  return resolveGitPluginSource(input);
}

/**
 * Git clone URLs Orvlet passes to `git` (specs/plugin-sources.md, "Git sources"): `https://`,
 * `ssh://` and scp-style `user@host:path`. A local path or `file://` URL is accepted only when the
 * user typed the source themselves (`allowLocal`), never from a marketplace manifest. Everything
 * else (`http://`, `ext::`, `fd::`, other transports, anything starting with `-`) is refused before
 * Git runs.
 */
export function assertAllowedGitCloneUrl(url: string, options: { allowLocal: boolean }): void {
  const value = url.trim();
  const refuse = (): never => {
    throw new Error(`Git source URL is not allowed (use https://, ssh:// or git@host:path): ${redactGitUrlForError(value)}`);
  };
  if (value.length === 0 || value !== url || value.startsWith("-") || /[\s\0]/u.test(value)) refuse();
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9.-]*:(?!\/\/).+/u.test(value)) return;
  const parsed = tryParseUrl(value);
  if (parsed) {
    if (parsed.protocol === "https:" || parsed.protocol === "ssh:") {
      if (!parsed.hostname || parsed.hostname.startsWith("-")) refuse();
      return;
    }
    if (parsed.protocol === "file:" && options.allowLocal) return;
    refuse();
  }
  if (options.allowLocal && isAbsolute(value)) return;
  refuse();
}

export function redactGitUrlForError(value: string): string {
  const parsed = tryParseUrl(value);
  if (parsed && (parsed.username || parsed.password)) {
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  }
  return value.slice(0, 200);
}

/** A commit pin passed to `git checkout`: hexadecimal only, so it can never be read as an option. */
export function assertGitCommitPin(sha: string): void {
  if (!/^[0-9a-f]{7,64}$/iu.test(sha)) {
    throw new Error("Plugin source commit must be a hexadecimal Git commit ID");
  }
}

/** `git clone` arguments for a plugin source from a marketplace manifest; `--` ends the options. */
export function buildPluginSourceCloneArgs(input: {
  url: string;
  ref?: string;
  sha?: string;
  dir: string;
}): string[] {
  assertAllowedGitCloneUrl(input.url, { allowLocal: false });
  if (input.sha) assertGitCommitPin(input.sha);
  const args = ["clone"];
  if (!input.sha) args.push("--depth", "1");
  if (input.ref) args.push(`--branch=${input.ref}`);
  args.push("--", input.url, input.dir);
  return args;
}

/** `git clone` arguments for a marketplace the user added; `--` ends the options. */
export function buildMarketplaceCloneArgs(input: {
  url: string;
  ref?: string;
  sparse: boolean;
  dir: string;
}): string[] {
  assertAllowedGitCloneUrl(input.url, { allowLocal: true });
  const args = ["clone", "--depth", "1"];
  if (input.ref) args.push(`--branch=${input.ref}`);
  if (input.sparse) args.push("--filter=blob:none", "--sparse");
  args.push("--", input.url, input.dir);
  return args;
}

export async function clonePluginSource(
  url: string,
  ref: string | undefined,
  sha?: string,
  signal?: AbortSignal,
): Promise<string> {
  const cloneArgs = { url, ...(ref ? { ref } : {}), ...(sha ? { sha } : {}), dir: "" };
  buildPluginSourceCloneArgs(cloneArgs);
  const dir = await mkdtemp(join(tmpdir(), "orvlet-plugin-src-"));
  const args = buildPluginSourceCloneArgs({ ...cloneArgs, dir });
  try {
    await execGitCloneWithRetry(args, dir, signal);
    if (sha) await execGitCommand(["-C", dir, "checkout", sha], signal);
    return dir;
  } catch (error) {
    const cleanupError = await cleanupPluginSourceBestEffort(async () => {
      await rm(dir, { force: true, recursive: true });
    });
    throw appendPluginSourceCleanupError(error, cleanupError);
  }
}

export async function resolveRepositoryMarketplaceSource(
  url: string,
  ref: string | undefined,
  sparsePaths: string[] | undefined,
  signal?: AbortSignal,
): Promise<ResolvedPluginSourceRoot> {
  // sparsePaths There is already MarketplaceSource The contract. Archive First you need to download the entire store
  // It will allow the original to sparse clone large repositories fail at the download limit; within Archive Until the equal price is not achieved,
  // A clear retention system Git of sparse checkout and router.
  if (!sparsePaths?.length) {
    try {
      return await resolveGitHubArchiveSource({ pin: ref, signal, url });
    } catch (error) {
      if (!shouldFallbackGitHubArchiveToGit(error)) {
        throw createArchiveFetchError(url, error);
      }
    }
  }
  const dir = await cloneMarketplaceSource(url, ref, sparsePaths, signal);
  return {
    cleanup: async () => {
      await rm(dir, { force: true, recursive: true });
    },
    path: dir,
  };
}

export async function cloneMarketplaceSource(
  url: string,
  ref: string | undefined,
  sparsePaths: string[] | undefined,
  signal?: AbortSignal,
): Promise<string> {
  const cloneArgs = { url, ...(ref ? { ref } : {}), sparse: Boolean(sparsePaths?.length), dir: "" };
  buildMarketplaceCloneArgs(cloneArgs);
  const dir = await mkdtemp(join(tmpdir(), "orvlet-marketplace-src-"));
  const args = buildMarketplaceCloneArgs({ ...cloneArgs, dir });
  try {
    await execGitCloneWithRetry(args, dir, signal);
    if (sparsePaths?.length) {
      await execGitCommand(["-C", dir, "sparse-checkout", "set", ...sparsePaths], signal);
    }
    return dir;
  } catch (error) {
    await rm(dir, { force: true, recursive: true });
    throw error;
  }
}

export async function execGitCloneWithRetry(
  args: string[],
  targetDir: string,
  signal?: AbortSignal,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= GIT_CLONE_MAX_ATTEMPTS; attempt += 1) {
    try {
      throwIfPluginOperationAborted(signal);
      if (attempt > 1) {
        await rm(targetDir, { force: true, recursive: true });
        await mkdir(targetDir, { recursive: true });
      }
      await execGitCommand(args, signal, targetDir);
      return;
    } catch (error) {
      lastError = error;
      if (attempt >= GIT_CLONE_MAX_ATTEMPTS || !isRetryableGitCloneError(error)) {
        throw error;
      }
      // GitHub of coincidence RPC/recv timeout It will be official marketplace add and failure.
      // Only for a clear network type clone Errors to make short tests to avoid confidentiality errors, such as covering permissions, routes or the absence of storage.
      await delay(GIT_CLONE_RETRY_DELAY_MS * attempt, signal);
    }
  }
  throw lastError;
}

/**
 * Runs Git for a plugin or marketplace source the user chose to install: hardened as a
 * `user-action` (specs/git-hardening.md). The user's credential helper and SSH setup apply; the CLI
 * has no trust store, so a repository that names its own programs runs with them off. A clone runs
 * inside its new, empty target folder with discovery stopped at the parent, so an enclosing
 * repository contributes no configuration.
 */
export async function execGitCommand(args: string[], signal?: AbortSignal, cloneTarget?: string): Promise<void> {
  throwIfPluginOperationAborted(signal);
  const source = args.find((arg) => arg.includes("://") || arg.startsWith("git@") || arg.startsWith("git+"));
  const gitBinary = await resolveHardenedGitBinary();
  if (!gitBinary) throw createGitUnavailableError(source ?? args.at(-1) ?? "Git operation");
  const result = await runHardenedGit(cloneTarget ?? process.cwd(), args, {
    trust: "user-action",
    gitBinary,
    baseEnv: buildMarketplaceGitEnv(),
    ...(cloneTarget ? { env: { GIT_CEILING_DIRECTORIES: dirname(cloneTarget) } } : {}),
    timeoutMs: GIT_COMMAND_TIMEOUT_MS,
    maxOutputBytes: 1024 * 1024 * 10,
    ...(signal ? { signal } : {}),
  });
  throwIfPluginOperationAborted(signal);
  if (result.exitCode !== 0 || result.abnormal) {
    const error = new Error(
      `Command failed: git ${args.join(" ")}${result.timedOut ? " (timed out)" : ""}\n${result.stderr.trim()}`,
    ) as Error & { stdout: string; stderr: string; code: number | null };
    error.stdout = result.stdout;
    error.stderr = result.stderr;
    error.code = result.exitCode;
    throw error;
  }
}

export function isRetryableGitCloneError(error: unknown): boolean {
  const output = getErrorOutput(error);
  return /RPC failed|Operation timed out|Recv failure|expected flush|early EOF|remote end hung up|HTTP\/2 stream|Connection reset|ETIMEDOUT|ECONNRESET|network timeout/iu.test(
    output,
  );
}

export function getErrorOutput(error: unknown): string {
  if (!isRecord(error)) {
    return error instanceof Error ? error.message : String(error);
  }
  const chunks = [
    error instanceof Error ? error.message : "",
    typeof error.stdout === "string" ? error.stdout : "",
    typeof error.stderr === "string" ? error.stderr : "",
  ];
  return chunks.filter(Boolean).join("\n");
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveDelay, rejectDelay) => {
    if (signal?.aborted) {
      rejectDelay(createPluginOperationCancelledError());
      return;
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timeout) {
        clearTimeout(timeout);
        timeout = undefined;
      }
      signal?.removeEventListener("abort", handleAbort);
    };
    const handleAbort = (): void => {
      cleanup();
      rejectDelay(createPluginOperationCancelledError());
    };
    timeout = setTimeout(() => {
      cleanup();
      resolveDelay();
    }, ms);
    signal?.addEventListener("abort", handleAbort, { once: true });
  });
}
