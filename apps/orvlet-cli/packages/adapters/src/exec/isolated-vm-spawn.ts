// Routes a Bash or terminal command into the project's local Linux VM
// (specs/isolated-vm-workspace-v153-row-736.md). The execution adapter spawns the signed native
// runner instead of a host shell; the runner boots one guest for the command's lifetime, relays
// stdin/stdout/stderr through the guest agent and stops the VM when the command ends. Every
// failure refuses the command; nothing here ever falls back to a host spawn.

import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type { ExecutionSandboxEnforcement, ExecutionSandboxPolicy } from "@orvlet/contracts";
import type { IsolatedVmResources } from "@orvlet/shared/command-isolation";
import type { ResolvedSpawnCommand } from "./execution-command.js";

export const VIRTUALIZATION_ENTITLEMENT = "com.apple.security.virtualization";
export const ISOLATED_VM_PROTOCOL_VERSION = 1;
export const ISOLATED_VM_GUEST_PORT = 7000;
export const ISOLATED_VM_CONNECT_TIMEOUT_SECONDS = 60;
/** The runner's own request-file limit; a larger request is refused before launch. */
export const ISOLATED_VM_MAX_REQUEST_BYTES = 1_048_576;
const MAX_SHARES = 64;
const GUEST_SHELL = "/bin/sh";
/** Host variables a guest command may see; everything else (credentials, startup files) stays on the Mac. */
const GUEST_ENVIRONMENT_ALLOWLIST = ["TERM", "LANG", "LC_ALL", "LC_CTYPE", "COLUMNS", "LINES", "NO_COLOR", "PAGER", "GIT_PAGER"];

export class IsolatedVmUnavailableError extends Error {
  constructor(message: string) {
    super(`The isolated VM could not run this command: ${message} The command was not run on this Mac.`);
    this.name = "IsolatedVmUnavailableError";
  }
}

export interface IsolatedVmShare {
  tag: string;
  hostPath: string;
  guestPath: string;
  readOnly: boolean;
}

export interface IsolatedVmRequestFile {
  version: number;
  requestId: string;
  nonce: string;
  kernelPath: string;
  initialRamdiskPath: string;
  workspaceShares: IsolatedVmShare[];
  network: "off" | "on";
  guestPort: number;
  command: { file: string; arguments: string[]; workingDirectory: string; environment: Record<string, string> };
  terminal: boolean;
  columns?: number;
  rows?: number;
  connectTimeoutSeconds: number;
}

export interface IsolatedVmSpawnInput {
  /** Shell command text (Bash, TerminalStart) or an explicit argv that runs as-is in the guest. */
  command: { shell: string } | { file: string; args: readonly string[] };
  hostCwd: string;
  enforcement: ExecutionSandboxEnforcement;
  resources: IsolatedVmResources | undefined;
  /** The command's computed host environment; only the allowlisted terminal variables reach the guest. */
  environment: Readonly<Record<string, string | undefined>>;
  terminal?: { columns: number; rows: number };
  offline: boolean;
  homeDir?: string;
  tmpDir?: string;
  /** Test seam: checks that the runner is signed with the virtualization entitlement. */
  hasVirtualizationEntitlement?: (runnerPath: string) => Promise<boolean>;
}

export interface IsolatedVmSpawn {
  command: ResolvedSpawnCommand;
  env: Record<string, string>;
  request: IsolatedVmRequestFile;
  requestPath: string;
  /** Removes the private request folder; safe to call more than once. */
  release: () => void;
}

/**
 * The enforcement of a command that must run in the VM, or undefined for a host command. A
 * VM-isolated request that also asks to leave the sandbox is refused (the core already refuses it).
 */
export function isolatedVmEnforcement(policy: ExecutionSandboxPolicy | undefined): ExecutionSandboxEnforcement | undefined {
  const enforcement = policy?.enforcement;
  if (enforcement?.isolation !== "vm") return undefined;
  if (policy?.enabled !== true || policy.dangerouslyDisableSandbox === true) {
    throw new IsolatedVmUnavailableError("a VM-isolated command cannot run outside the VM.");
  }
  return enforcement;
}

/** Validates the VM launch, writes the private request file and returns the runner spawn. */
export async function prepareIsolatedVmSpawn(input: IsolatedVmSpawnInput): Promise<IsolatedVmSpawn> {
  const enforcement = input.enforcement;
  if (enforcement.network === "allowlist") {
    throw new IsolatedVmUnavailableError("network allowlist is not available inside the VM yet; choose network off or on.");
  }
  if (enforcement.protectedRoots?.length || enforcement.privateTemporaryRoot) {
    throw new IsolatedVmUnavailableError("a dry run's protected folders cannot be enforced inside the VM.");
  }
  if (enforcement.credentialBrokers?.length) {
    throw new IsolatedVmUnavailableError("credential brokers need the network allowlist, which the VM does not offer.");
  }
  const resources = await validateResources(input.resources, input.hasVirtualizationEntitlement ?? hasEntitlement);
  const shares = await workspaceShares(enforcement, input.homeDir ?? homedir());
  const workingDirectory = await guestWorkingDirectory(input.hostCwd, shares);
  const command =
    "shell" in input.command
      ? { file: GUEST_SHELL, arguments: ["-c", input.command.shell] }
      : { file: input.command.file, arguments: [...input.command.args] };
  const environment: Record<string, string> = {};
  for (const key of GUEST_ENVIRONMENT_ALLOWLIST) {
    const value = input.environment[key];
    if (typeof value === "string" && !value.includes("\0")) environment[key] = value;
  }
  if (input.terminal) {
    environment.COLUMNS = String(input.terminal.columns);
    environment.LINES = String(input.terminal.rows);
  }
  const request: IsolatedVmRequestFile = {
    version: ISOLATED_VM_PROTOCOL_VERSION,
    requestId: randomUUID().toUpperCase(),
    nonce: randomBytes(16).toString("hex"),
    kernelPath: resources.kernelPath,
    initialRamdiskPath: resources.initialRamdiskPath,
    workspaceShares: shares,
    // Work offline: the guest gets no network device at all.
    network: input.offline ? "off" : enforcement.network === "on" ? "on" : "off",
    guestPort: ISOLATED_VM_GUEST_PORT,
    command: { ...command, workingDirectory, environment },
    terminal: input.terminal !== undefined,
    ...(input.terminal ? { columns: input.terminal.columns, rows: input.terminal.rows } : {}),
    connectTimeoutSeconds: ISOLATED_VM_CONNECT_TIMEOUT_SECONDS,
  };
  const text = JSON.stringify(request);
  if (Buffer.byteLength(text) > ISOLATED_VM_MAX_REQUEST_BYTES) {
    throw new IsolatedVmUnavailableError("the command is larger than the VM request limit.");
  }
  const folder = await mkdtemp(join(input.tmpDir ?? tmpdir(), "orvlet-vm-"));
  await chmod(folder, 0o700);
  const requestPath = join(folder, "request.json");
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    void rm(folder, { recursive: true, force: true }).catch(() => undefined);
  };
  try {
    await writeFile(requestPath, text, { mode: 0o600, flag: "wx" });
  } catch (error) {
    release();
    throw new IsolatedVmUnavailableError(`the private VM request could not be written (${(error as NodeJS.ErrnoException).code ?? "error"}).`);
  }
  return {
    command: { file: resources.runnerPath, args: [requestPath], cwdDialect: "posix", shell: false },
    // The runner needs no host secrets; the guest command gets only `request.command.environment`.
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ...(environment.TERM ? { TERM: environment.TERM } : {}) },
    request,
    requestPath,
    release,
  };
}

async function validateResources(
  resources: IsolatedVmResources | undefined,
  entitled: (runnerPath: string) => Promise<boolean>,
): Promise<IsolatedVmResources> {
  if (!resources) {
    throw new IsolatedVmUnavailableError("no VM runner, Linux kernel and initramfs are configured in the command sandbox settings.");
  }
  const checks: [string, string, number][] = [
    ["VM runner", resources.runnerPath, constants.X_OK],
    ["Linux kernel", resources.kernelPath, constants.R_OK],
    ["initramfs", resources.initialRamdiskPath, constants.R_OK],
  ];
  for (const [label, path, mode] of checks) {
    const info = isAbsolute(path) ? await stat(path).catch(() => undefined) : undefined;
    const usable = info?.isFile() === true && (await access(path, mode).then(() => true, () => false));
    if (!usable) throw new IsolatedVmUnavailableError(`the configured ${label} is missing or unreadable.`);
  }
  if (!(await entitled(resources.runnerPath))) {
    throw new IsolatedVmUnavailableError(`the VM runner is not signed with the ${VIRTUALIZATION_ENTITLEMENT} entitlement.`);
  }
  return resources;
}

const entitlementCache = new Map<string, Promise<boolean>>();

/** Reads the runner's signed entitlements with codesign; cached per file identity. */
async function hasEntitlement(runnerPath: string): Promise<boolean> {
  const info = await stat(runnerPath).catch(() => undefined);
  if (!info) return false;
  const key = `${runnerPath}:${info.mtimeMs}:${info.size}:${info.ino}`;
  let cached = entitlementCache.get(key);
  if (!cached) {
    cached = new Promise<boolean>((resolve) => {
      execFile("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", runnerPath], { timeout: 10_000, maxBuffer: 1_048_576 }, (error, stdout) => {
        if (error) return resolve(false);
        const text = String(stdout);
        resolve(new RegExp(`<key>${VIRTUALIZATION_ENTITLEMENT.replaceAll(".", "\\.")}</key>\\s*<true\\s*/>`, "u").test(text));
      });
    });
    entitlementCache.set(key, cached);
  }
  return cached;
}

/**
 * The explicit host folders the guest may see, under guest-only `/workspace/...` paths: the project
 * roots (read-only in Read only), plus, in Workspace write, extra writable folders and approved
 * grants. A root's `.git` folder is shared read-only on top, so Git hooks and configuration stay
 * protected as on the Mac. The host home, its parents and `/` are never shared.
 */
export async function workspaceShares(enforcement: ExecutionSandboxEnforcement, homeDir: string): Promise<IsolatedVmShare[]> {
  if (!enforcement.workspaceRoot) throw new IsolatedVmUnavailableError("the task has no local workspace folder to share.");
  const writable = enforcement.mode === "workspace-write";
  const realHome = await realpath(homeDir).catch(() => homeDir);
  const shares: IsolatedVmShare[] = [];
  const usedGuestPaths = new Set<string>();
  const usedHostPaths = new Set<string>();
  const add = async (hostPath: string, readOnly: boolean, required: boolean) => {
    const real = await realpath(hostPath).catch(() => undefined);
    const info = real ? await stat(real).catch(() => undefined) : undefined;
    if (!real || !info?.isDirectory()) {
      if (required) throw new IsolatedVmUnavailableError("a selected workspace folder is missing or is not a folder.");
      return undefined;
    }
    if (real === sep || real === realHome || realHome.startsWith(`${real}${sep}`)) {
      throw new IsolatedVmUnavailableError("the home folder, or a folder that contains it, cannot be shared with the VM.");
    }
    if (usedHostPaths.has(real)) return undefined;
    usedHostPaths.add(real);
    const name = (basename(real).replace(/[^A-Za-z0-9._-]/gu, "_").replace(/^\.+/u, "_") || "workspace").slice(0, 48);
    let guestPath = `/workspace/${name}`;
    for (let index = 2; usedGuestPaths.has(guestPath); index += 1) guestPath = `/workspace/${name}-${index}`;
    usedGuestPaths.add(guestPath);
    const share: IsolatedVmShare = { tag: `orvlet${shares.length}`, hostPath: real, guestPath, readOnly };
    shares.push(share);
    return share;
  };
  const roots = [enforcement.workspaceRoot, ...(enforcement.additionalWorkspaceRoots ?? [])];
  for (const [index, root] of roots.entries()) {
    const share = await add(root, !writable, index === 0);
    if (share && writable) await protectGitFolder(share, shares);
  }
  if (writable) {
    for (const root of [...(enforcement.extraWritableRoots ?? []), ...(enforcement.grantedWritableRoots ?? [])]) {
      const share = await add(root, false, false);
      if (share) await protectGitFolder(share, shares);
    }
  }
  if (shares.length > MAX_SHARES) throw new IsolatedVmUnavailableError("too many folders are selected for the VM.");
  return shares;
}

async function protectGitFolder(share: IsolatedVmShare, shares: IsolatedVmShare[]): Promise<void> {
  const gitPath = join(share.hostPath, ".git");
  const info = await stat(gitPath).catch(() => undefined);
  // A `.git` file points at a Git folder outside the share, which the guest never sees.
  if (!info?.isDirectory()) return;
  shares.push({ tag: `orvlet${shares.length}`, hostPath: await realpath(gitPath), guestPath: `${share.guestPath}/.git`, readOnly: true });
}

/** Maps the host working folder into the share that contains it (the deepest match). */
export async function guestWorkingDirectory(hostCwd: string, shares: readonly IsolatedVmShare[]): Promise<string> {
  const real = await realpath(hostCwd).catch(() => undefined);
  if (!real) throw new IsolatedVmUnavailableError("the command folder is missing.");
  let best: { share: IsolatedVmShare; rest: string } | undefined;
  for (const share of shares) {
    const rest = relative(share.hostPath, real);
    if (rest.startsWith("..") || isAbsolute(rest)) continue;
    if (!best || share.hostPath.length > best.share.hostPath.length) best = { share, rest };
  }
  if (!best) throw new IsolatedVmUnavailableError("the command folder is outside the folders shared with the VM.");
  return best.rest ? `${best.share.guestPath}/${best.rest.split(sep).join("/")}` : best.share.guestPath;
}
