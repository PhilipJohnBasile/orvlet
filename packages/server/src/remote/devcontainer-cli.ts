import { posix } from "node:path";
import type { IRemoteBackend } from "@orvlet/server/remote/backend.js";
import { quotePosixShellArg } from "@orvlet/server/remote/posixShell.js";

const PROFILE_MOUNT_PATH = "/orvlet-profile";
const MAX_CAPTURED_STDOUT_BYTES = 1024 * 1024;

export interface ResolvedDevContainerConfig {
  workspaceFolder: string;
  configPath: string;
}

export interface DevContainerUpResult {
  outcome: "success";
  containerId: string;
  remoteWorkspaceFolder: string;
  remoteUser?: string;
}

function requireAbsolutePosixPath(value: string, label: string): string {
  const normalized = value.trim();
  if (
    !normalized ||
    !posix.isAbsolute(normalized) ||
    normalized.includes("\0") ||
    /[\r\n]/u.test(normalized)
  ) {
    throw new Error(`${label} must be an absolute path on the Dev Container host`);
  }
  return posix.normalize(normalized);
}

export async function resolveDevContainerConfig(
  host: Pick<IRemoteBackend, "exists">,
  workspaceFolder: string,
  options?: { signal?: AbortSignal },
): Promise<ResolvedDevContainerConfig> {
  const folder = requireAbsolutePosixPath(workspaceFolder, "Workspace folder");
  const candidates = [
    posix.join(folder, ".devcontainer", "devcontainer.json"),
    posix.join(folder, ".devcontainer.json"),
  ];
  for (const configPath of candidates) {
    if (await awaitHostOperation(() => host.exists(configPath), options?.signal)) {
      return { workspaceFolder: folder, configPath };
    }
  }
  throw new Error(
    `No Dev Container configuration was found at ${candidates[0]} or ${candidates[1]}`,
  );
}

/** Prints the host's Dev Container CLI and Docker server versions; it always exits 0. */
export const DEV_CONTAINER_VERSION_PROBE =
  "printf 'cli=%s\\n' \"$(devcontainer --version 2>/dev/null)\"; " +
  "printf 'docker=%s\\n' \"$(docker version --format '{{.Server.Version}}' 2>/dev/null)\"";

/** The first CLI release that still sees container starts on Docker 29 (devcontainers/cli#1103). */
export const MINIMUM_DEV_CONTAINER_CLI_FOR_DOCKER_29 = "0.80.2";

function versionParts(value: string | undefined): number[] | undefined {
  const match = value?.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/u);
  return match ? match.slice(1, 4).map(Number) : undefined;
}

/**
 * Docker 29 dropped the legacy `id`/`status` fields from container events, and Dev Container CLI
 * releases before 0.80.2 wait for a start event they can no longer recognize, so `up` never
 * returns. Returns the user-facing problem for that pairing, or undefined when the versions are
 * compatible or either version is unknown (the probe never blocks a start on its own).
 */
export function devContainerCliCompatibilityProblem(probeOutput: string): string | undefined {
  const field = (name: string) => probeOutput.match(new RegExp(`^${name}=(.*)$`, "mu"))?.[1];
  const cli = versionParts(field("cli"));
  const docker = versionParts(field("docker"));
  if (!cli || !docker || docker[0]! < 29) return undefined;
  const minimum = versionParts(MINIMUM_DEV_CONTAINER_CLI_FOR_DOCKER_29)!;
  for (let index = 0; index < 3; index += 1) {
    if (cli[index]! > minimum[index]!) return undefined;
    if (cli[index]! < minimum[index]!) {
      return `The Dev Container CLI on the selected host is ${cli.join(".")}, which cannot see container starts on Docker ${docker.join(".")} and would wait forever. Update it to ${MINIMUM_DEV_CONTAINER_CLI_FOR_DOCKER_29} or later on that host and try again.`;
    }
  }
  return undefined;
}

export function buildDevContainerUpCommand(params: {
  workspaceFolder: string;
  configPath: string;
  profilePath: string;
  profileIdentity: string;
}): string {
  if (params.profilePath.includes(",")) {
    throw new Error("The Dev Container profile path cannot contain a comma");
  }
  const mount = `type=bind,source=${params.profilePath},target=${PROFILE_MOUNT_PATH}`;
  return [
    "devcontainer up",
    "--workspace-folder",
    quotePosixShellArg(params.workspaceFolder),
    "--config",
    quotePosixShellArg(params.configPath),
    "--mount",
    quotePosixShellArg(mount),
    "--id-label",
    quotePosixShellArg(`orvlet.devcontainer-profile=${params.profileIdentity}`),
    "--log-format json",
  ].join(" ");
}

export function buildDevContainerExecCommand(params: {
  workspaceFolder: string;
  configPath: string;
  profileIdentity: string;
  command: string;
}): string {
  const cliArguments = [
    "devcontainer",
    "exec",
    "--workspace-folder",
    params.workspaceFolder,
    "--config",
    params.configPath,
    // `up` labels the container with only this id label (a custom id label replaces the CLI's
    // default folder labels), so exec must look it up by the same label or it finds nothing.
    "--id-label",
    `orvlet.devcontainer-profile=${params.profileIdentity}`,
    // No --log-format json here: it makes the CLI wrap the command's own output in JSON log
    // lines on stderr and leave stdout empty, which breaks stdio passthrough (the remote
    // server speaks over this exec's stdin/stdout). Default text logs stay on stderr.
    "env",
    `ORVLET_DATA_BASE_DIR=${PROFILE_MOUNT_PATH}`,
    `ORVLET_DESKTOP_HOME_DIR=${PROFILE_MOUNT_PATH}`,
    "/bin/sh",
    "-c",
    params.command,
  ];
  return cliArguments.map(quotePosixShellArg).join(" ");
}

export function parseDevContainerUpResult(stdout: string): DevContainerUpResult {
  const candidates = [stdout.trim()];
  const lines = stdout.trim().split(/\r?\n/u);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (line?.startsWith("{")) candidates.push(line);
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (!parsed || typeof parsed !== "object") continue;
      const result = parsed as Record<string, unknown>;
      if (
        result.outcome !== "success" ||
        typeof result.containerId !== "string" ||
        !result.containerId.trim() ||
        typeof result.remoteWorkspaceFolder !== "string" ||
        !posix.isAbsolute(result.remoteWorkspaceFolder)
      ) {
        continue;
      }
      return {
        outcome: "success",
        containerId: result.containerId,
        remoteWorkspaceFolder: result.remoteWorkspaceFolder,
        ...(typeof result.remoteUser === "string" ? { remoteUser: result.remoteUser } : {}),
      };
    } catch {
      // The CLI may emit its result after newline-delimited JSON logs.
    }
  }
  throw new Error("The Dev Container CLI returned an invalid startup result");
}

export async function runHostCommand(
  host: Pick<IRemoteBackend, "exec">,
  command: string,
  purpose: string,
  options?: { signal?: AbortSignal },
): Promise<{ stdout: string; exitCode: number }> {
  if (options?.signal?.aborted) {
    throw createAbortError();
  }
  const stream = await awaitHostOperation(() => host.exec(command), options?.signal);
  const chunks: Buffer[] = [];
  let capturedBytes = 0;
  stream.stdout.on("data", (chunk: Buffer | string) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (capturedBytes >= MAX_CAPTURED_STDOUT_BYTES) return;
    const captured = buffer.subarray(0, MAX_CAPTURED_STDOUT_BYTES - capturedBytes);
    chunks.push(captured);
    capturedBytes += captured.length;
  });
  // CLI diagnostics may contain project paths and lifecycle output; consume but never log or
  // include them in an app error.
  stream.stderr.on("data", () => undefined);

  const exitCode = await new Promise<number>((resolve, reject) => {
    let settled = false;
    let closeSubscription: { dispose(): void } | undefined;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      options?.signal?.removeEventListener("abort", onAbort);
      closeSubscription?.dispose();
      stream.stdout.off("error", onError);
      stream.stderr.off("error", onError);
      callback();
    };
    const onError = (error: Error) => finish(() => reject(error));
    const onAbort = () => finish(() => reject(createAbortError()));
    closeSubscription = stream.onClose((code) => finish(() => resolve(code)));
    stream.stdout.on("error", onError);
    stream.stderr.on("error", onError);
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    stream.stdin.end();
    if (options?.signal?.aborted) onAbort();
  });
  const stdout = Buffer.concat(chunks).toString("utf8");
  if (exitCode !== 0) {
    throw new Error(`${purpose} failed on the selected host (exit code ${exitCode})`);
  }
  return { stdout, exitCode };
}

// The caller owns host cleanup; late prerequisite results cannot resume a canceled startup.
function awaitHostOperation<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  if (!signal) return operation();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve().then(() => {
      if (signal.aborted) throw createAbortError();
      return operation();
    }).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) reject(createAbortError());
        else resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function createAbortError(): Error {
  const error = new Error("Dev Container connection canceled");
  error.name = "AbortError";
  return error;
}
