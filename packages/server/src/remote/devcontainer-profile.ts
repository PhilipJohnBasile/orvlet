import { createHash } from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve, posix } from "node:path";
import { buildRemoteWorkspaceIdentity, type SSHConnectOptions } from "@orvlet/shared";
import type { IRemoteBackend } from "@orvlet/server/remote/backend.js";
import { quotePosixShellArg } from "@orvlet/server/remote/posixShell.js";
import { runHostCommand } from "./devcontainer-cli.js";

export interface DevContainerHostIdentity {
  kind: "local" | "ssh";
  sshTarget?: Pick<
    SSHConnectOptions,
    "host" | "port" | "username" | "sshConfigAlias" | "jumpHosts"
  >;
}

export interface DevContainerBackendOptions {
  workspaceFolder: string;
  hostIdentity: DevContainerHostIdentity;
  /** Local profile root override is intended for isolated tests. */
  localDataBaseDir?: string;
  signal?: AbortSignal;
}

export function createProfileIdentity(params: {
  hostIdentity: DevContainerHostIdentity;
  workspaceFolder: string;
  configPath: string;
}): string {
  const sshTarget = params.hostIdentity.sshTarget;
  if (params.hostIdentity.kind === "ssh" && !sshTarget) {
    throw new Error("The Dev Container SSH execution host requires an SSH target");
  }
  // Shared authority rules exclude aliases, jump routing and credentials from durable identity.
  // Keep the existing local-host hash format; resolved workspace/config paths remain separate.
  const hostIdentity = params.hostIdentity.kind === "local"
    ? { kind: "local" }
    : buildRemoteWorkspaceIdentity("/", { kind: "ssh", ...sshTarget! });
  return createHash("sha256")
    .update(
      JSON.stringify({
        hostIdentity,
        workspaceFolder: params.workspaceFolder,
        configPath: params.configPath,
      }),
    )
    .digest("hex");
}

/** Resolves one durable owner before its profile path or CLI id label is used. */
export async function resolveDevContainerProfile(
  host: IRemoteBackend,
  params: { workspaceFolder: string; configPath: string },
  options: Pick<DevContainerBackendOptions, "hostIdentity" | "localDataBaseDir" | "signal">,
): Promise<{ identity: string; profilePath: string }> {
  const identityParams = {
    hostIdentity: options.hostIdentity,
    workspaceFolder: params.workspaceFolder,
    configPath: params.configPath,
  };
  const canonical = createProfileIdentity(identityParams);
  const local = options.hostIdentity.kind === "local";
  const legacy = createHash("sha256").update(JSON.stringify(identityParams)).digest("hex");
  // The single host-side lock covers inventory, adoption and atomic alias publication. An alias
  // keeps the previous directory AND CLI label; opaque legacy directories are never guessed from.
  const command = [
    "set -eu",
    ': "${HOME:?Dev Container host has no home directory}"',
    local
      ? `base=${quotePosixShellArg(resolve(options.localDataBaseDir ?? (process.env.ORVLET_DATA_BASE_DIR?.trim() || homedir()), ".orvlet", "devcontainers"))}`
      : 'base="$HOME/.orvlet/devcontainers"',
    'aliases="$base/.profile-aliases"',
    `canonical='${canonical}'`,
    `legacy='${legacy}'`,
    `local_host='${local ? "1" : "0"}'`,
    'fail() { printf "ERROR\\n%s\\n" "$1"; exit 0; }',
    '[ ! -L "$base" ] && [ ! -L "$aliases" ] || fail invalid',
    'mkdir -p "$base" "$aliases"',
    'lock="$base/.profile-resolution-lock"',
    'mkdir "$lock" 2>/dev/null || fail busy',
    'record_check="$lock/record-check"',
    "temporary=''",
    'trap \'[ -z "$temporary" ] || rm -f "$temporary"; rm -f "$record_check"; rmdir "$lock"\' 0',
    "trap 'exit 143' 1 2 15",
    'valid() { case "$1" in ""|*[!0-9a-f]*) return 1;; esac; [ "${#1}" -eq 64 ]; }',
    "claimed=''",
    "selected=''",
    "count=0",
    'for alias in "$aliases"/*.profile; do',
    '  [ -e "$alias" ] || [ -L "$alias" ] || continue',
    '  count=$((count + 1)); [ "$count" -le 512 ] || fail limit',
    '  [ -f "$alias" ] && [ ! -L "$alias" ] || fail invalid',
    '  bytes=$(wc -c < "$alias"); [ "$bytes" -eq 64 ] || [ "$bytes" -eq 65 ] || fail invalid',
    // Validate raw bytes first: command substitution can discard NUL bytes in some shells.
    // A file under the owned lock avoids accepting a failed utility hidden by a pipeline.
    '  LC_ALL=C tr -d \'0-9a-f\\n\' < "$alias" > "$record_check"',
    '  [ ! -s "$record_check" ] || fail invalid',
    '  owner=${alias##*/}; owner=${owner%.profile}; valid "$owner" || fail invalid',
    '  value=$(cat "$alias"); valid "$value" || fail invalid',
    '  [ -d "$base/$value" ] && [ ! -L "$base/$value" ] || fail invalid',
    '  case " $claimed " in *" $value "*) fail ambiguous;; esac',
    '  claimed="$claimed $value"',
    '  [ "$owner" != "$canonical" ] || selected=$value',
    'done',
    'if [ -z "$selected" ]; then',
    '  [ "$count" -lt 512 ] || fail limit',
    '  if [ "$local_host" = 1 ]; then',
    '    selected=$canonical',
    '    case " $claimed " in *" $selected "*) fail ambiguous;; esac',
    '    if [ -e "$base/$selected" ] || [ -L "$base/$selected" ]; then',
    '      [ -d "$base/$selected" ] && [ ! -L "$base/$selected" ] || fail invalid',
    '    fi',
    '  else',
    "  candidate=''; count=0",
    '  for profile in "$base"/*; do',
    '    [ -e "$profile" ] || [ -L "$profile" ] || continue',
    '    key=${profile##*/}; valid "$key" || continue',
    '    [ -d "$profile" ] && [ ! -L "$profile" ] || fail invalid',
    '    case " $claimed " in *" $key "*)',
    '      [ "$key" != "$canonical" ] && [ "$key" != "$legacy" ] || fail ambiguous',
    '      continue;;',
    '    esac',
    '    count=$((count + 1)); [ "$count" -le 1 ] || fail ambiguous',
    '    [ "$key" = "$canonical" ] || [ "$key" = "$legacy" ] || fail unidentified',
    '    candidate=$key',
    '  done',
    '  selected=${candidate:-$canonical}',
    '  fi',
    '  mkdir -p "$base/$selected"',
    '  chmod 700 "$base/$selected"',
    '  temporary=$(mktemp "$aliases/.alias.XXXXXX")',
    '  printf "%s\\n" "$selected" > "$temporary"',
    '  chmod 600 "$temporary"',
    '  mv "$temporary" "$aliases/$canonical.profile"',
    "  temporary=''",
    'fi',
    'printf "OK\\n%s\\n%s" "$selected" "$base/$selected"',
  ].join("\n");
  const { stdout } = await runHostCommand(host, command, "Resolving the Dev Container profile", {
    signal: options.signal,
  });
  const [status, selected, profilePath, ...extra] = stdout.split("\n");
  if (status === "ERROR") {
    if (selected === "busy") {
      throw new Error("A Dev Container profile operation is already in progress. Wait for it to finish before reconnecting; if no operation is running, review .orvlet/devcontainers/.profile-resolution-lock on the execution host.");
    }
    throw new Error(`The Dev Container profile could not be selected safely. Explicit profile selection or migration is required: review ownership on the execution host. After explicitly selecting the retained profile, its 64-character directory hash can be recorded in .orvlet/devcontainers/.profile-aliases/${canonical}.profile. Each profile must have one owner. Unidentified profiles can also block a new SSH workspace. Preserve all existing profiles; none were moved or merged.`);
  }
  if (
    status !== "OK" || !selected || !/^[0-9a-f]{64}$/u.test(selected) || extra.length > 0 ||
    !profilePath || !posix.isAbsolute(profilePath) || profilePath.includes("\0") || /[\r\n,]/u.test(profilePath) ||
    !profilePath.endsWith(`/.orvlet/devcontainers/${selected}`)
  ) {
    throw new Error("The execution host returned an invalid Dev Container profile resolution");
  }
  return { identity: selected, profilePath };
}

export async function createDevContainerProfilePath(
  host: IRemoteBackend,
  identity: string,
  options: Pick<DevContainerBackendOptions, "hostIdentity" | "localDataBaseDir" | "signal">,
): Promise<string> {
  if (options.signal?.aborted) {
    const error = new Error("Dev Container connection canceled");
    error.name = "AbortError";
    throw error;
  }
  if (options.hostIdentity.kind === "local") {
    const baseDir =
      options.localDataBaseDir ?? (process.env.ORVLET_DATA_BASE_DIR?.trim() || homedir());
    const profilePath = resolve(baseDir, ".orvlet", "devcontainers", identity);
    await mkdir(profilePath, { recursive: true, mode: 0o700 });
    await chmod(profilePath, 0o700);
    return profilePath;
  }

  const relativePath = `.orvlet/devcontainers/${identity}`;
  const command = [
    "set -eu",
    ': "${HOME:?Dev Container host has no home directory}"',
    `profile="$HOME/${relativePath}"`,
    'mkdir -p "$profile"',
    'chmod 700 "$profile"',
    'printf %s "$profile"',
  ].join("; ");
  const profilePath = (
    await runHostCommand(host, command, "Dev Container profile setup", { signal: options.signal })
  ).stdout.trim();
  if (
    !posix.isAbsolute(profilePath) ||
    profilePath.includes("\0") ||
    /[\r\n,]/u.test(profilePath)
  ) {
    throw new Error("The SSH host returned an invalid Dev Container profile path");
  }
  return profilePath;
}
