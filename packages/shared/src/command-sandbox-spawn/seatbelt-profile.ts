// Generates the macOS Seatbelt (SBPL) profile for a sandboxed command (specs/command-sandbox.md).
// Paths are never interpolated into the profile text: they are passed to sandbox-exec as -D
// parameters, so the profile is stable across machines and no path needs SBPL escaping.

import type { CommandSandboxNetwork } from "../command-sandbox.js";
import type { CommandSandboxPathPlan } from "./sandbox-paths.js";
import { unixSocketSeatbeltRules } from "../unix-socket-rules.js";

export const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

/** Mach services ordinary command-line tools need; nothing that launches or scripts other apps. */
const BASE_MACH_SERVICES = [
  "com.apple.system.opendirectoryd.libinfo",
  "com.apple.system.opendirectoryd.membership",
  "com.apple.system.notification_center",
  "com.apple.system.logger",
  "com.apple.logd",
  "com.apple.diagnosticd",
  "com.apple.cfprefsd.daemon",
  "com.apple.cfprefsd.agent",
  "com.apple.FSEvents",
  "com.apple.system.DirectoryService.libinfo_v1",
] as const;

/** Extra services TLS clients and name resolution need when network access is on. */
const NETWORK_MACH_SERVICES = [
  "com.apple.dnssd.service",
  "com.apple.mDNSResponder",
  "com.apple.trustd",
  "com.apple.trustd.agent",
  "com.apple.SecurityServer",
  "com.apple.networkd",
  "com.apple.ocspd",
  "com.apple.nsurlsessiond",
] as const;

/** Services TLS clients need to verify certificates when only the network proxy is reachable. */
const PROXY_ONLY_MACH_SERVICES = [
  "com.apple.trustd",
  "com.apple.trustd.agent",
  "com.apple.SecurityServer",
] as const;

const DEVICE_WRITE_RULES = [
  '(literal "/dev/null")',
  '(literal "/dev/zero")',
  '(literal "/dev/dtracehelper")',
  '(literal "/dev/tty")',
  '(regex #"^/dev/ttys[0-9]+$")',
  '(regex #"^/dev/fd/[0-9]+$")',
] as const;

/** `orvlet-th-<uid>-<hash>`, the terminal host folder name (`resolveTerminalHostDir`). */
const TERMINAL_HOST_FOLDER_REGEX = "/orvlet-th-[0-9]+-[0-9a-f]+(/|$)";
export const TERMINAL_HOST_DENY_RULES: readonly string[] = [
  `(deny file-read* file-write* (regex #"${TERMINAL_HOST_FOLDER_REGEX}"))`,
  `(deny network-outbound (remote unix-socket (path-regex #"${TERMINAL_HOST_FOLDER_REGEX}")))`,
];

/**
 * A kept provider host's private folders (specs/persistent-provider-hosts.md): `run/provider-hosts`
 * under the settings folder, and its short-socket fallback `orvlet-provider-<16 hex>` in the
 * temporary folder. Their attach record and socket hand out the Orvlet Engine's token and can end
 * the engine, so, like the terminal host, no sandboxed command may read, write or connect to them.
 */
const PROVIDER_HOST_FOLDER_REGEXES = ["/run/provider-hosts(/|$)", "/orvlet-provider-[0-9a-f]+(/|$)"] as const;
export const PROVIDER_HOST_DENY_RULES: readonly string[] = PROVIDER_HOST_FOLDER_REGEXES.flatMap((regex) => [
  `(deny file-read* file-write* (regex #"${regex}"))`,
  `(deny network-outbound (remote unix-socket (path-regex #"${regex}")))`,
]);

export interface SeatbeltProfile {
  /** SBPL text passed with -p. */
  profile: string;
  /** -D name=value parameters referenced by the profile. */
  parameters: Array<[name: string, value: string]>;
}

export function buildSeatbeltProfile(input: {
  mode: "read-only" | "workspace-write";
  network: CommandSandboxNetwork;
  paths: CommandSandboxPathPlan;
  /**
   * Loopback port of the running network proxy (network allowlist). Without it, `allowlist`
   * allows no network at all.
   */
  networkProxyPort?: number;
  /** Deny rules for Orvlet's private state (private-state-rules.ts), resolved for this user. */
  privateStateRules: readonly string[];
  /** Unix-domain sockets (absolute, resolved) the user allowed or denied (row 1898). */
  unixSockets?: { allow: readonly string[]; deny: readonly string[] };
}): SeatbeltProfile {
  const parameters: Array<[string, string]> = [];
  const param = (prefix: string, index: number, value: string): string => {
    const name = `${prefix}_${index}`;
    parameters.push([name, value]);
    return `(param "${name}")`;
  };

  const writableRules = input.paths.writableRoots.map(
    (root, index) => `(subpath ${param("WRITABLE_ROOT", index, root)})`,
  );
  const protectedRules = [
    ...input.paths.protectedSubpaths.map(
      (path, index) => `(subpath ${param("PROTECTED_SUBPATH", index, path)})`,
    ),
    ...input.paths.protectedLiterals.map(
      (path, index) => `(literal ${param("PROTECTED_FILE", index, path)})`,
    ),
  ];

  const lines = [
    "(version 1)",
    `; Orvlet command sandbox: mode ${input.mode}, network ${input.network}`,
    "(deny default)",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow signal (target same-sandbox))",
    "(allow process-info* (target same-sandbox))",
    "(allow file-read*)",
    '(allow file-ioctl (regex #"^/dev/"))',
    "(allow pseudo-tty)",
    "(allow sysctl-read)",
    "(allow ipc-posix-shm*)",
    "(allow ipc-posix-sem*)",
    `(allow mach-lookup ${BASE_MACH_SERVICES.map((name) => `(global-name "${name}")`).join(" ")})`,
    `(allow file-write* ${DEVICE_WRITE_RULES.join(" ")})`,
  ];
  if (writableRules.length > 0) {
    lines.push(`(allow file-write* ${writableRules.join(" ")})`);
  }
  if (protectedRules.length > 0) {
    // Later rules win in SBPL, so protection placed after the writable roots takes effect.
    lines.push(`(deny file-write* ${protectedRules.join(" ")})`);
  }
  const hiddenRules = [
    ...(input.paths.hiddenFolders ?? []).map((path, index) => `(subpath ${param("HIDDEN_FOLDER", index, path)})`),
    ...(input.paths.hiddenFiles ?? []).map((path, index) => `(literal ${param("HIDDEN_FILE", index, path)})`),
  ];
  if (hiddenRules.length > 0) {
    // After every allow rule, so a hidden path is never readable or writable (specs/cli-sandbox.md).
    lines.push(`(deny file-read* file-write* ${hiddenRules.join(" ")})`);
  }
  if (input.network === "allowlist" && input.networkProxyPort !== undefined) {
    const port = input.networkProxyPort;
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`Invalid network proxy port: ${String(port)}`);
    }
    // Only the proxy's loopback port: no DNS, no other local port, no Unix-domain socket. A tool
    // that ignores the proxy variables fails to connect (specs/command-sandbox.md).
    lines.push(`(allow network-outbound (remote ip "localhost:${port}"))`);
    lines.push(
      `(allow mach-lookup ${PROXY_ONLY_MACH_SERVICES.map((name) => `(global-name "${name}")`).join(" ")})`,
    );
  }
  if (input.network === "on") {
    lines.push("(allow network*)");
    lines.push("(allow system-socket)");
    lines.push(
      `(allow mach-lookup ${NETWORK_MACH_SERVICES.map((name) => `(global-name "${name}")`).join(" ")})`,
    );
  }
  // Individual Unix-domain sockets the user allowed or denied (specs/command-sandbox.md, "Unix
  // sockets"): allowed ones connect even when the network is off or restricted to the proxy, denied
  // ones are refused even with the network on. Denies come last among them and win.
  if (input.unixSockets && (input.unixSockets.allow.length > 0 || input.unixSockets.deny.length > 0)) {
    lines.push(...unixSocketSeatbeltRules(input.unixSockets));
  }
  // The terminal host's private folder (specs/persistent-terminals.md) lies inside a temporary
  // folder that sandboxed commands may write. Its token and socket start unsandboxed shells, so no
  // sandboxed command may read, write or connect to anything in it. Kept provider hosts' folders
  // (specs/persistent-provider-hosts.md) likewise. Last, so they win.
  lines.push(...PROVIDER_HOST_DENY_RULES);
  lines.push(...input.privateStateRules);
  lines.push(...TERMINAL_HOST_DENY_RULES);
  return { profile: `${lines.join("\n")}\n`, parameters };
}

/** argv prefix: sandbox-exec -p <profile> -D k=v … -- (the command follows). */
/**
 * Work offline (specs/offline-mode.md) for a command that is not otherwise sandboxed: everything is
 * allowed except network traffic that leaves this Mac. Loopback and Unix-domain sockets stay
 * allowed (local model servers keep working); DNS resolution is refused, so no name query leaves.
 */
export function buildOfflineSeatbeltProfile(): SeatbeltProfile {
  return {
    profile: [
      "(version 1)",
      "; Orvlet: working offline",
      "(allow default)",
      // getaddrinfo reaches mDNSResponder through this Unix socket (macOS 27), not only through the
      // Mach services below. It must precede the loopback allow: Seatbelt applies the last matching
      // rule, and a network-outbound deny placed after it also refused loopback connections.
      '(deny network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))',
      '(deny network-outbound (remote ip "*:*"))',
      '(allow network-outbound (remote ip "localhost:*"))',
      '(deny mach-lookup (global-name "com.apple.dnssd.service"))',
      '(deny mach-lookup (global-name "com.apple.mDNSResponder"))',
    ].join("\n"),
    parameters: [],
  };
}

export function seatbeltCommandPrefix(profile: SeatbeltProfile): string[] {
  const args = ["-p", profile.profile];
  for (const [name, value] of profile.parameters) {
    args.push("-D", `${name}=${value}`);
  }
  return args;
}
