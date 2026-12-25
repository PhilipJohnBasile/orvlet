// Linux browser host setup (specs/browser-host-setup.md, row 3058): detects a blocked Chrome sandbox, missing shared
// libraries and missing fonts, prints the exact command that fixes them, and applies the fix when that command runs
// with the right to. Never runs implicitly: only the explicit command installs anything. Re-running changes nothing
// that is already in place; without root it only reports what it would change.
import { execFile } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const APPARMOR_PROFILE_PATH = "/etc/apparmor.d/orvlet-chrome";
/** Allows the user namespaces Chrome's sandbox needs on hosts that restrict them (Ubuntu 23.10+). */
export const APPARMOR_PROFILE = `# Managed by "orvlet browser setup". Lets the managed Chrome use user namespaces for its sandbox.
abi <abi/4.0>,
include <tunables/global>

profile orvlet-chrome /**/{chrome,chrome-linux/chrome,headless_shell,chrome-headless-shell,chrome-linux64/chrome}* flags=(unconfined) {
  userns,
  include if exists <local/orvlet-chrome>
}
`;

/** Debian/Ubuntu packages Chrome for Testing needs, and fonts so pages do not render as empty boxes. */
export const SETUP_PACKAGES = [
  "libnss3", "libatk1.0-0", "libatk-bridge2.0-0", "libcups2", "libdrm2", "libxkbcommon0", "libxcomposite1",
  "libxdamage1", "libxfixes3", "libxrandr2", "libgbm1", "libasound2", "libpango-1.0-0", "libcairo2",
  "fonts-liberation", "fonts-noto-color-emoji", "fonts-dejavu-core",
] as const;

/**
 * Libraries renamed with a `t64` suffix in the 64-bit time transition. Either name counts as installed; on Ubuntu 24.04
 * and later the old name is only virtual and `apt-get install` refuses it, so the install name is chosen per host.
 */
export const T64_RENAMES: Readonly<Record<string, string>> = {
  libasound2: "libasound2t64",
  "libatk1.0-0": "libatk1.0-0t64",
  "libatk-bridge2.0-0": "libatk-bridge2.0-0t64",
  libcups2: "libcups2t64",
};

export interface HostProbe {
  platform: string;
  isRoot: boolean;
  hasSudo: boolean;
  hasApt: boolean;
  /** Contents of the kernel switches that block an unprivileged sandbox, null when absent. */
  sandboxSwitches: { appArmorRestrictsUserns: string | null; unprivilegedUsernsClone: string | null; maxUserNamespaces: string | null };
  appArmorAvailable: boolean;
  missingPackages: string[];
  profileCurrent: boolean;
}

export interface SetupPlan {
  supported: boolean;
  sandboxBlocked: boolean;
  needsProfile: boolean;
  installPackages: string[];
  /** Nothing to do. */
  ok: boolean;
}

export function planSetup(probe: HostProbe): SetupPlan {
  if (probe.platform !== "linux") return { supported: false, sandboxBlocked: false, needsProfile: false, installPackages: [], ok: true };
  const s = probe.sandboxSwitches;
  const appArmorBlocks = s.appArmorRestrictsUserns?.trim() === "1";
  const kernelBlocks = s.unprivilegedUsernsClone?.trim() === "0" || s.maxUserNamespaces?.trim() === "0";
  const needsProfile = appArmorBlocks && !probe.profileCurrent;
  const installPackages = probe.hasApt ? probe.missingPackages : [];
  return {
    supported: true,
    sandboxBlocked: appArmorBlocks || kernelBlocks,
    needsProfile,
    installPackages,
    ok: !needsProfile && installPackages.length === 0 && !kernelBlocks,
  };
}

/** The exact command, for how this process was started: sudo is included only when it is needed and available. */
export function setupCommand(started: { execPath: string; scriptPath?: string }, probe: Pick<HostProbe, "isRoot" | "hasSudo">): string {
  const quote = (value: string) => (/^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);
  const base = [started.execPath, ...(started.scriptPath ? [started.scriptPath] : []), "browser", "setup"].map(quote).join(" ");
  return !probe.isRoot && probe.hasSudo ? `sudo ${base}` : base;
}

export function describeProblems(plan: SetupPlan, command: string): string[] {
  if (!plan.supported || plan.ok) return [];
  const lines: string[] = [];
  if (plan.sandboxBlocked) lines.push("The browser sandbox is blocked on this host (unprivileged user namespaces are restricted).");
  if (plan.installPackages.length) lines.push(`Missing browser libraries or fonts: ${plan.installPackages.join(", ")}.`);
  lines.push(`Run this once to fix it: ${command}`);
  return lines;
}

type Run = (file: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

const defaultRun: Run = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: 600_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, DEBIAN_FRONTEND: "noninteractive", LC_ALL: "C" } }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? ((error as unknown as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });

async function readOrNull(path: string): Promise<string | null> {
  try {
    return (await readFile(path, "utf8")).trim();
  } catch {
    return null;
  }
}

export async function probeHost(run: Run = defaultRun): Promise<HostProbe> {
  const platform = process.platform;
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const exists = async (path: string) => stat(path).then(() => true, () => false);
  const hasSudo = (await run("/bin/sh", ["-c", "command -v sudo"])).code === 0;
  const hasApt = await exists("/usr/bin/apt-get");
  const missingPackages: string[] = [];
  if (hasApt) {
    for (const name of SETUP_PACKAGES) {
      const renamed = T64_RENAMES[name];
      const names = renamed ? [name, renamed] : [name];
      let installed = false;
      for (const candidate of names) if ((await run("/usr/bin/dpkg", ["-s", candidate])).code === 0) installed = true;
      if (!installed) missingPackages.push(name);
    }
  }
  return {
    platform,
    isRoot,
    hasSudo,
    hasApt,
    sandboxSwitches: {
      appArmorRestrictsUserns: await readOrNull("/proc/sys/kernel/apparmor_restrict_unprivileged_userns"),
      unprivilegedUsernsClone: await readOrNull("/proc/sys/kernel/unprivileged_userns_clone"),
      maxUserNamespaces: await readOrNull("/proc/sys/user/max_user_namespaces"),
    },
    appArmorAvailable: await exists("/sys/kernel/security/apparmor") || (await exists("/etc/apparmor.d")),
    missingPackages,
    profileCurrent: (await readOrNull(APPARMOR_PROFILE_PATH)) === APPARMOR_PROFILE.trim(),
  };
}

/** True when `apt-cache policy` gives the package a real candidate version (a virtual package shows `(none)`). */
async function hasCandidate(run: Run, name: string): Promise<boolean> {
  const policy = await run("/usr/bin/apt-cache", ["policy", name]);
  const candidate = /^\s*Candidate:\s*(\S+)/mu.exec(policy.stdout)?.[1];
  return policy.code === 0 && candidate !== undefined && candidate !== "(none)";
}

/** The names apt can install: a renamed library under the first spelling with a candidate, old name first. */
export async function installNames(run: Run, packages: readonly string[]): Promise<string[]> {
  const names: string[] = [];
  for (const name of packages) {
    const renamed = T64_RENAMES[name];
    if (!renamed || (await hasCandidate(run, name))) names.push(name);
    else names.push((await hasCandidate(run, renamed)) ? renamed : name);
  }
  return names;
}

export interface SetupReport {
  lines: string[];
  exitCode: number;
  changed: boolean;
}

/** Runs the setup. Without root it changes nothing and reports what it would. Safe to run again. */
export async function runHostSetup(options: { started: { execPath: string; scriptPath?: string }; run?: Run; probe?: HostProbe; profilePath?: string }): Promise<SetupReport> {
  const run = options.run ?? defaultRun;
  const probe = options.probe ?? (await probeHost(run));
  const plan = planSetup(probe);
  const lines: string[] = [];
  if (!plan.supported) return { lines: ["Browser host setup is only needed on Linux."], exitCode: 0, changed: false };
  if (plan.ok) return { lines: ["Browser host setup: nothing to do. The sandbox, libraries and fonts are in place."], exitCode: 0, changed: false };
  const command = setupCommand(options.started, probe);
  if (plan.sandboxBlocked && !plan.needsProfile && !probe.profileCurrent && probe.sandboxSwitches.appArmorRestrictsUserns?.trim() !== "1") {
    lines.push("The kernel disables unprivileged user namespaces (kernel.unprivileged_userns_clone=0 or user.max_user_namespaces=0). Enable them with sysctl; this command does not change kernel settings.");
  }
  const steps: string[] = [];
  if (plan.needsProfile) steps.push(`write ${options.profilePath ?? APPARMOR_PROFILE_PATH} and load it`);
  if (plan.installPackages.length) steps.push(`apt-get install ${plan.installPackages.join(" ")}`);
  if (!probe.isRoot) {
    lines.push(`Would: ${steps.join("; ") || "nothing"}.`, `Nothing was changed. To apply, run: ${command}`);
    return { lines, exitCode: steps.length ? 1 : 0, changed: false };
  }
  let failed = false;
  if (plan.needsProfile) {
    const path = options.profilePath ?? APPARMOR_PROFILE_PATH;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, APPARMOR_PROFILE, { mode: 0o644 });
    lines.push(`Wrote ${path}.`);
    const loaded = probe.appArmorAvailable ? await run("/sbin/apparmor_parser", ["-r", path]) : { code: 127, stdout: "", stderr: "apparmor_parser is not available" };
    lines.push(loaded.code === 0 ? "Loaded the AppArmor profile." : `The AppArmor profile was written but could not be loaded here (${loaded.stderr.trim().split("\n")[0] || "unknown error"}). It loads at the next boot or with: apparmor_parser -r ${path}`);
  }
  if (plan.installPackages.length) {
    const update = await run("/usr/bin/apt-get", ["update", "-qq"]);
    if (update.code !== 0) lines.push(`apt-get update failed: ${update.stderr.trim().split("\n")[0]}`);
    const names = await installNames(run, plan.installPackages);
    const installed = await run("/usr/bin/apt-get", ["install", "-y", "--no-install-recommends", ...names]);
    if (installed.code === 0) lines.push(`Installed: ${names.join(", ")}.`);
    else {
      failed = true;
      lines.push(`apt-get install failed: ${installed.stderr.trim().split("\n").slice(-2).join(" ")}`);
    }
    await run("/usr/bin/fc-cache", ["-f"]);
  }
  return { lines, exitCode: failed ? 1 : 0, changed: true };
}

/** The problems and exact command to append to a failed browser launch on Linux; empty when the host is fine. */
export async function linuxSetupHint(): Promise<string> {
  try {
    const probe = await probeHost();
    const plan = planSetup(probe);
    if (plan.ok) return "";
    const lines = describeProblems(plan, setupCommand({ execPath: process.execPath, ...(process.argv[1] ? { scriptPath: process.argv[1] } : {}) }, probe));
    return `\n${lines.join("\n")}`;
  } catch {
    return "";
  }
}
