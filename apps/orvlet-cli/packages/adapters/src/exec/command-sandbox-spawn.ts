// Applies the OS command sandbox to a prepared Bash spawn (specs/command-sandbox.md).

import type { ExecutionNetworkAccessPort, ExecutionSandboxPolicy } from "@orvlet/contracts";
import { prepareSandboxedSpawn } from "../sandbox/command-sandbox.js";
import { homedir, tmpdir } from "node:os";
import {
  buildOfflineSeatbeltProfile,
  buildPrivateStateSeatbeltProfile,
  compileDenyReadSeatbeltRules,
  createPrivateStateRulesCache,
  privateTemporaryEnv,
  SANDBOX_EXEC_PATH,
  seatbeltCommandPrefix,
} from "@orvlet/shared/command-sandbox-spawn";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import { denyReadSeatbeltRules } from "@orvlet/shared/deny-read-rules";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { maskCredentialContent, mergeMaskedFileEntries } from "@orvlet/shared/credential-masking";
import { resolveUnixSocketEntries } from "@orvlet/shared/unix-socket-rules";
import type { CommandNetworkProxy, NetworkProxyLease } from "../sandbox/network-proxy.js";
import type { CommandSandboxSettingsStore } from "../sandbox/settings-store.js";
import type { ResolvedSpawnCommand } from "./execution-command.js";

export const COMMAND_SANDBOX_ENV = "ORVLET_COMMAND_SANDBOX";

export interface CommandSandboxSpawnOptions {
  homeDir?: string;
  tmpDir?: string;
  platform: NodeJS.Platform;
  /** Network allowlist (specs/command-sandbox.md): the shared proxy and this command's decisions. */
  networkProxy?: () => CommandNetworkProxy;
  networkAccess?: ExecutionNetworkAccessPort;
  /**
   * Startup creation of the configured Herd folder (specs/herd-sandbox-lifecycle.md). Awaited
   * before bubblewrap preparation, which still fails closed when the folder is absent or unsafe.
   */
  herdFolderReady?: Promise<unknown>;
}

/**
 * Returns the spawn command wrapped with sandbox-exec (macOS) or bwrap (Linux). Throws when the
 * request asks for enforcement the platform cannot provide, so the command fails instead of
 * running unconfined.
 */
export async function wrapSpawnCommandWithSandbox(
  command: ResolvedSpawnCommand,
  policy: ExecutionSandboxPolicy | undefined,
  store: CommandSandboxSettingsStore,
  options: CommandSandboxSpawnOptions,
): Promise<{
  command: ResolvedSpawnCommand;
  env?: Record<string, string>;
  /** Ends this command's network proxy lease; call after the command exited. */
  release?: () => void;
}> {
  const offline = currentOfflineModeState()?.isOffline() === true;
  const requested = policy?.enabled === true ? policy.enforcement : undefined;
  const darwin = options.platform === "darwin";
  // Cached per environment and settings stamp (specs/command-sandbox.md); a location that cannot be
  // written into a rule throws, and the command is refused.
  const privateStateRules = darwin ? await PRIVATE_STATE_RULES.get(process.env, options.homeDir ?? homedir(), await store.settingsStamp()) : undefined;
  // Deny-read rules (specs/command-sandbox.md, "Deny-read rules"): refused for every command on
  // macOS, sandboxed or not, after every allow rule.
  const denyReadRules =
    darwin && policy?.denyRead?.entries.length
      ? await compileDenyReadSeatbeltRules(policy.denyRead.entries, {
          workspaceRoots: policy.denyRead.workspaceRoots,
          homeDir: options.homeDir ?? homedir(),
        })
      : [];
  if (!requested || policy?.dangerouslyDisableSandbox === true) {
    // Private-state guard (specs/command-sandbox.md): Full access still may not reach Orvlet's
    // private state. The caller asks for it unless the user opted the project out; it fails closed.
    if ((policy?.privateStateGuard === true || denyReadRules.length > 0) && darwin) {
      if ((await store.detectEnforcement()) !== "seatbelt") {
        throw new Error(
          policy?.privateStateGuard === true
            ? "The private-state guard is required on this Mac but sandbox-exec is not available; the command was not run."
            : "Deny-read rules need sandbox-exec, which is not available on this Mac; the command was not run.",
        );
      }
      return wrapPrivateStateGuard(
        command,
        [...(policy?.privateStateGuard === true ? privateStateRules! : []), ...denyReadRules],
        offline,
      );
    }
    // Work offline (specs/offline-mode.md): an unsandboxed command still may not leave this Mac.
    return offline ? wrapOffline(command, store, options) : { command };
  }
  // While offline a sandboxed command gets no network at all (no allowlist proxy either).
  const enforcementRequest = offline ? { ...requested, network: "off" as const } : requested;

  const enforcement = await store.detectEnforcement();
  if (enforcement === "none") {
    throw new Error(
      "The command sandbox is required for this command but is not available on this system; the command was not run.",
    );
  }
  // Network allowlist: only Seatbelt can confine a command to the proxy's loopback port. Without
  // a decision port (or on Linux, where bubblewrap unshares the network) no proxy is offered and
  // the profile allows no network at all.
  let lease: NetworkProxyLease | undefined;
  if (
    enforcementRequest.network === "allowlist" &&
    enforcement === "seatbelt" &&
    options.networkAccess &&
    options.networkProxy
  ) {
    lease = await options.networkProxy().acquire(options.networkAccess, (enforcementRequest.credentialBrokers?.length ? { credentialBrokers: enforcementRequest.credentialBrokers } : {}));
  }
  // Credential files (row 1809): the real file is refused, a masked copy is provided.
  const masked = policy?.maskedFiles?.length
    ? await prepareMaskedCredentialFiles(policy.maskedFiles, options.homeDir ?? homedir(), options.tmpDir ?? tmpdir())
    : undefined;
  let sandboxed: Awaited<ReturnType<typeof prepareSandboxedSpawn>>;
  try {
    if (enforcement === "bubblewrap") await options.herdFolderReady;
    sandboxed = await prepareSandboxedSpawn({
      enforcement,
      bubblewrapPath: await store.getBubblewrapPath(),
      mode: enforcementRequest.mode,
      network: enforcementRequest.network,
      ...(lease ? { networkProxyPort: lease.port } : {}),
      workspaceRoot: enforcementRequest.workspaceRoot,
      additionalWorkspaceRoots: enforcementRequest.additionalWorkspaceRoots,
      extraWritableRoots: enforcementRequest.extraWritableRoots,
      ...(enforcementRequest.grantedWritableRoots?.length
        ? { grantedWritableRoots: enforcementRequest.grantedWritableRoots }
        : {}),
      ...(enforcementRequest.protectedRoots?.length ? { protectedRoots: enforcementRequest.protectedRoots } : {}),
      ...(enforcementRequest.privateTemporaryRoot ? { privateTemporaryRoot: enforcementRequest.privateTemporaryRoot } : {}),
      homeDir: options.homeDir,
      tmpDir: options.tmpDir,
      platform: options.platform,
      ...(privateStateRules
        ? { privateStateRules: [...privateStateRules, ...denyReadRules, ...(masked && darwin ? masked.denyRules : [])] }
        : {}),
      ...(enforcementRequest.unixSockets && enforcement === "seatbelt"
        ? { unixSockets: await resolveUnixSockets(enforcementRequest.unixSockets, options.homeDir ?? homedir()) }
        : {}),
      // bubblewrap cannot allow or deny connect(2) per socket or per file: hide the denied sockets
      // and the credential files that were replaced by masked copies.
      ...(enforcement === "bubblewrap"
        ? {
            hiddenPaths: [
              ...(enforcementRequest.unixSockets
                ? (await resolveUnixSockets(enforcementRequest.unixSockets, options.homeDir ?? homedir())).deny
                : []),
              ...(masked?.originals ?? []),
            ],
          }
        : {}),
    });
  } catch (error) {
    lease?.release();
    await masked?.cleanup();
    throw error;
  }
  const inner = toExplicitArgv(command);
  return {
    command: {
      ...command,
      args: [...sandboxed.prefixArgs, inner.file, ...inner.args],
      file: sandboxed.file,
      shell: false,
    },
    env: {
      ...lease?.env,
      [COMMAND_SANDBOX_ENV]: enforcementRequest.mode,
      ...privateTemporaryEnv(enforcementRequest.privateTemporaryRoot),
      ...(masked ? masked.env : {}),
    },
    ...(lease || masked
      ? {
          release: () => {
            lease?.release();
            void masked?.cleanup();
          },
        }
      : {}),
  };
}

/** Temporary and cache folders of a command confined to a private scratch folder. */
const PRIVATE_STATE_RULES = createPrivateStateRulesCache();

/**
 * Resolved socket paths for Seatbelt: each entry as written and its real path, because Seatbelt
 * matches resolved paths (`/var/run/docker.sock` is often a link into the home folder).
 */
async function resolveUnixSockets(
  sockets: { allow: readonly string[]; deny: readonly string[] },
  homeDir: string,
): Promise<{ allow: string[]; deny: string[] }> {
  const expand = async (entries: readonly string[]) => {
    const paths = resolveUnixSocketEntries(entries, homeDir);
    const real = await Promise.all(paths.map((path) => realpath(path).catch(() => path)));
    return [...new Set([...paths, ...real])];
  };
  return { allow: await expand(sockets.allow), deny: await expand(sockets.deny) };
}

/**
 * Masked copies of credential files for one run (row 1809): a private 0700 folder in the temporary
 * directory holds one 0600 copy per file; the originals are refused to the command (Seatbelt deny
 * rules on macOS, hidden paths with bubblewrap) and `ORVLET_MASKED_FILES` maps each original to its
 * copy as JSON. A file that does not exist has no copy and stays refused.
 */
async function prepareMaskedCredentialFiles(
  entries: NonNullable<ExecutionSandboxPolicy["maskedFiles"]>,
  homeDir: string,
  tempDir: string,
): Promise<{ denyRules: string[]; originals: string[]; env: Record<string, string>; cleanup: () => Promise<void> } | undefined> {
  const merged = mergeMaskedFileEntries(
    entries.map((entry) => ({ path: entry.path, ...(entry.spans ? { spans: [...entry.spans] } : {}) })),
    homeDir,
  );
  if (merged.length === 0) return undefined;
  const folder = await mkdtemp(join(tempDir, "orvlet-masked-"));
  await chmod(folder, 0o700);
  const mapping: Record<string, string> = {};
  const originals = new Set<string>();
  for (const [index, entry] of merged.entries()) {
    originals.add(entry.path);
    originals.add(await realpath(entry.path).catch(() => entry.path));
    let content: string;
    try {
      content = await readFile(entry.path, "utf8");
    } catch {
      continue;
    }
    const copy = join(folder, `${index}-${basename(entry.path).replace(/[^\w.-]/gu, "_")}`);
    await writeFile(copy, maskCredentialContent(content, entry.spans), { mode: 0o600 });
    mapping[entry.path] = copy;
  }
  const paths = [...originals];
  return {
    denyRules: denyReadSeatbeltRules({ paths, patterns: [], origins: {} }),
    originals: paths,
    env: { ORVLET_MASKED_FILES: JSON.stringify(mapping) },
    cleanup: () => rm(folder, { recursive: true, force: true }),
  };
}

function wrapPrivateStateGuard(
  command: ResolvedSpawnCommand,
  rules: readonly string[],
  offline: boolean,
): { command: ResolvedSpawnCommand } {
  const inner = toExplicitArgv(command);
  return {
    command: {
      ...command,
      file: SANDBOX_EXEC_PATH,
      args: [...seatbeltCommandPrefix(buildPrivateStateSeatbeltProfile(rules, { offline })), inner.file, ...inner.args],
      shell: false,
    },
  };
}

async function wrapOffline(
  command: ResolvedSpawnCommand,
  store: CommandSandboxSettingsStore,
  options: CommandSandboxSpawnOptions,
): Promise<{ command: ResolvedSpawnCommand }> {
  const enforcement = await store.detectEnforcement();
  const inner = toExplicitArgv(command);
  if (enforcement === "seatbelt") {
    return {
      command: {
        ...command,
        file: SANDBOX_EXEC_PATH,
        args: [...seatbeltCommandPrefix(buildOfflineSeatbeltProfile()), inner.file, ...inner.args],
        shell: false,
      },
    };
  }
  const bubblewrap = enforcement === "bubblewrap" ? await store.getBubblewrapPath() : undefined;
  if (bubblewrap && options.platform === "linux") {
    return {
      command: {
        ...command,
        file: bubblewrap,
        args: ["--dev-bind", "/", "/", "--unshare-net", "--die-with-parent", "--", inner.file, ...inner.args],
        shell: false,
      },
    };
  }
  throw new Error(
    "Orvlet is working offline and cannot keep this command off the network on this system, so it was not run.",
  );
}

/** Converts a Node `shell: true|string` spawn into an explicit shell argv. POSIX only. */
function toExplicitArgv(command: ResolvedSpawnCommand): { file: string; args: string[] } {
  if (command.shell === false) return { file: command.file, args: command.args };
  const shell = typeof command.shell === "string" ? command.shell : "/bin/sh";
  const line = [command.file, ...command.args].join(" ");
  return { file: shell, args: ["-c", line] };
}
