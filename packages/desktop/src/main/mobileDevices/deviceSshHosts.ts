/**
 * Simulator and emulator hosts over SSH (row 3165, specs/device-ssh-hosts.md). A host is an alias the system `ssh`
 * understands; every connection is `BatchMode=yes` (no password prompt) with `StrictHostKeyChecking=yes` against
 * Orvlet's own known-hosts store, so an unknown key is shown to the user and trusted explicitly. Main owns the
 * processes: a command runs with a timeout and an output cap, the remote command line is built only from
 * validated ids, and removing a host ends its commands. Electron-free; ssh is injected for tests.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
  androidScreenInputShellArgs,
  iosIdbInputShellArgs,
  isIosSimulatorUdid,
  parseAdbDevices,
  parseSimctlDeviceList,
  type MobileDeviceScreenCapture,
  type MobileDeviceScreenDevice,
  type MobileDeviceScreenInputResult,
  type MobileDeviceScreenInput,
} from "@orvlet/shared/mobile-devices";
import { runMobileDeviceCommand } from "@orvlet/shared/mobile-devices-node";

export interface DeviceHost {
  id: string;
  /** A host name or an ssh config alias. */
  alias: string;
  user?: string;
  port: number;
  /** Absolute path of an identity file; used with IdentitiesOnly. */
  identityFile?: string;
}

export interface SshRun {
  exitCode: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
}
export type SshRunner = (args: string[], options: { timeoutMs: number; maxBytes: number; signal?: AbortSignal }) => Promise<SshRun>;

export const defaultSshRunner: SshRunner = async (args, options) => {
  const result = await runMobileDeviceCommand("/usr/bin/ssh", args, { timeoutMs: options.timeoutMs, maxStdoutBytes: options.maxBytes, ...(options.signal ? { signal: options.signal } : {}) });
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, timedOut: result.timedOut };
};

const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/u;
const USER = /^[A-Za-z_][A-Za-z0-9._-]{0,63}$/u;
const MAX_HOSTS = 10;
// Where adb and emulator usually live on the host. The host's own ANDROID_HOME / ANDROID_SDK_ROOT are honoured when its ssh sessions set them.
const REMOTE_PATH =
  'PATH=$PATH:/usr/local/bin:/opt/homebrew/bin:$HOME/Library/Android/sdk/platform-tools:$HOME/Library/Android/sdk/emulator:$HOME/Android/Sdk/platform-tools:$HOME/Android/Sdk/emulator:$HOME/Android/sdk/platform-tools${ANDROID_HOME:+:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator}${ANDROID_SDK_ROOT:+:$ANDROID_SDK_ROOT/platform-tools:$ANDROID_SDK_ROOT/emulator}';

export type HostInputResult = { ok: true; host: DeviceHost } | { ok: false; message: string };

/** Validates what the user typed; nothing here reaches a shell. */
export function validateHostInput(input: unknown): HostInputResult {
  if (typeof input !== "object" || input === null) return { ok: false, message: "Enter a host." };
  const record = input as Record<string, unknown>;
  const alias = typeof record.alias === "string" ? record.alias.trim() : "";
  if (!ALIAS.test(alias)) return { ok: false, message: "Use a host name or an ssh config alias: letters, digits, dots, dashes, no spaces." };
  const user = typeof record.user === "string" && record.user.trim() ? record.user.trim() : undefined;
  if (user !== undefined && !USER.test(user)) return { ok: false, message: "That user name is not valid." };
  const port = record.port === undefined || record.port === "" ? 22 : Number(record.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, message: "The port must be between 1 and 65535." };
  const identity = typeof record.identityFile === "string" && record.identityFile.trim() ? record.identityFile.trim() : undefined;
  if (identity !== undefined && (!isAbsolute(identity) || /[\0\n\r]/u.test(identity) || identity.split("/").includes(".."))) return { ok: false, message: "The identity file must be an absolute path." };
  return { ok: true, host: { id: randomUUID(), alias, ...(user ? { user } : {}), port, ...(identity ? { identityFile: identity } : {}) } };
}

export interface TestLine {
  name: string;
  ok: boolean;
  detail: string;
}
export type HostTestResult =
  | { ok: true; lines: TestLine[] }
  | { ok: false; kind: "unknown-host-key"; message: string; keyType: string; fingerprint: string; keyBase64: string }
  | { ok: false; kind: "failed"; message: string };

export function remoteDeviceId(hostId: string, platform: "ios" | "android", id: string): string {
  return `ssh:${hostId}:${platform}:${id}`;
}
export function parseRemoteDeviceId(value: string): { hostId: string; platform: "ios" | "android"; id: string } | null {
  const match = /^ssh:([0-9a-f-]{36}):(ios|android):(.{1,200})$/u.exec(value);
  return match ? { hostId: match[1]!, platform: match[2] as "ios" | "android", id: match[3]! } : null;
}
const androidSerial = (value: string) => /^[A-Za-z0-9._:-]{1,100}$/u.test(value);

export function createDeviceHosts(options: {
  filePath: string;
  /** Orvlet's own known-hosts store (written by Trust this key). */
  knownHostsPath: string;
  run?: SshRunner;
  /** Reads a presented host key without trusting it: `ssh-keyscan`-style. Absent uses the system tool. */
  scanKey?: (host: DeviceHost) => Promise<{ keyType: string; keyBase64: string; fingerprint: string } | null>;
  trustKey: (host: DeviceHost, key: { keyType: string; keyBase64: string }) => Promise<void>;
}) {
  const run = options.run ?? defaultSshRunner;
  const active = new Map<string, Set<AbortController>>();
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.catch(() => undefined);
    return next;
  };

  const load = async (): Promise<DeviceHost[]> => {
    try {
      const parsed: unknown = JSON.parse(await readFile(options.filePath, "utf8"));
      return (Array.isArray(parsed) ? parsed : []).flatMap((entry) => {
        const checked = validateHostInput(entry);
        const id = (entry as { id?: unknown }).id;
        return checked.ok && typeof id === "string" && /^[0-9a-f-]{36}$/u.test(id) ? [{ ...checked.host, id }] : [];
      });
    } catch {
      return [];
    }
  };
  const save = async (hosts: DeviceHost[]) => {
    await mkdir(dirname(options.filePath), { recursive: true });
    const temporary = `${options.filePath}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(hosts), { mode: 0o600 });
    await rename(temporary, options.filePath);
  };

  /** The argument list for one command on a host; `remote` is one shell command built by this module. */
  const sshArgs = (host: DeviceHost, remote: string): string[] => [
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", `UserKnownHostsFile=${options.knownHostsPath} ${join(homedir(), ".ssh", "known_hosts")}`,
    "-o", "GlobalKnownHostsFile=/dev/null",
    "-o", "ConnectTimeout=8",
    "-o", "ServerAliveInterval=5",
    "-o", "ServerAliveCountMax=2",
    "-o", "ControlMaster=no",
    ...(host.identityFile ? ["-i", host.identityFile, "-o", "IdentitiesOnly=yes"] : []),
    "-p", String(host.port),
    ...(host.user ? ["-l", host.user] : []),
    "--",
    host.alias,
    remote,
  ];

  async function exec(host: DeviceHost, remote: string, timeoutMs: number, maxBytes: number): Promise<SshRun> {
    const controller = new AbortController();
    const set = active.get(host.id) ?? new Set<AbortController>();
    set.add(controller);
    active.set(host.id, set);
    try {
      return await run(sshArgs(host, remote), { timeoutMs, maxBytes, signal: controller.signal });
    } finally {
      set.delete(controller);
    }
  }

  const sshFailure = (result: SshRun): string => {
    const text = result.stderr.trim();
    if (result.timedOut) return "The host did not answer in time.";
    if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/iu.test(text)) return "The host key is not trusted or has changed.";
    if (/Permission denied/iu.test(text)) return "SSH refused the login. Orvlet never asks for a password: use a key (ssh-agent or an identity file).";
    return text.split("\n").at(-1)?.slice(0, 300) || "SSH could not connect.";
  };

  const iosCapture = (udid: string) => `f=$(mktemp /tmp/orvlet-shot.XXXXXX) && xcrun simctl io '${udid}' screenshot --type=png "$f" >/dev/null 2>&1 && cat "$f"; rc=$?; rm -f "$f"; exit $rc`;

  return {
    list: () => load(),
    async add(input: unknown): Promise<HostInputResult> {
      const checked = validateHostInput(input);
      if (!checked.ok) return checked;
      return serial(async () => {
        const hosts = await load();
        if (hosts.length >= MAX_HOSTS) return { ok: false as const, message: `At most ${MAX_HOSTS} hosts.` };
        if (hosts.some((host) => host.alias === checked.host.alias && host.port === checked.host.port && host.user === checked.host.user)) return { ok: false as const, message: "That host is already added." };
        await save([...hosts, checked.host]);
        return checked;
      });
    },
    /** Removes the host, ends everything running on it, and returns whether it existed. */
    async remove(hostId: string): Promise<boolean> {
      return serial(async () => {
        const hosts = await load();
        const next = hosts.filter((host) => host.id !== hostId);
        for (const controller of active.get(hostId) ?? []) controller.abort();
        active.delete(hostId);
        if (next.length === hosts.length) return false;
        await save(next);
        return true;
      });
    },
    async test(hostId: string): Promise<HostTestResult> {
      const host = (await load()).find((candidate) => candidate.id === hostId);
      if (!host) return { ok: false, kind: "failed", message: "That host is not in the list." };
      const probe = await exec(host, "uname -s", 15_000, 4096);
      if (probe.exitCode !== 0) {
        if (/Host key verification failed|No .* host key is known|not known by any other names/iu.test(probe.stderr) && !/CHANGED/iu.test(probe.stderr)) {
          const key = await (options.scanKey ?? defaultScanKey)(host);
          if (key) return { ok: false, kind: "unknown-host-key", message: "This host's key is not trusted yet. Check the fingerprint with the host's owner, then trust it.", ...key };
        }
        return { ok: false, kind: "failed", message: sshFailure(probe) };
      }
      const platform = probe.stdout.toString("utf8").trim();
      const lines: TestLine[] = [{ name: "SSH", ok: true, detail: "Connected with a trusted host key." }, { name: "Platform", ok: platform === "Darwin" || platform === "Linux", detail: platform || "unknown" }];
      const tools = await exec(
        host,
        `${REMOTE_PATH}; (node --version 2>/dev/null | sed 's/^/node=/' || true); command -v xcrun >/dev/null 2>&1 && xcrun simctl help >/dev/null 2>&1 && echo simctl=ok; command -v idb >/dev/null 2>&1 && echo idb=ok; command -v adb >/dev/null 2>&1 && echo adb=ok; command -v emulator >/dev/null 2>&1 && echo emulator=ok; true`,
        20_000,
        8192,
      );
      const found = new Set(tools.stdout.toString("utf8").split("\n").map((line) => line.trim()).filter(Boolean));
      const node = [...found].find((line) => line.startsWith("node="));
      lines.push({ name: "Node", ok: node !== undefined, detail: node ? node.slice(5) : "not found (not required for devices)" });
      lines.push({ name: "simctl (iOS Simulator)", ok: found.has("simctl=ok"), detail: found.has("simctl=ok") ? "found" : platform === "Darwin" ? "missing: install Xcode" : "not available on Linux" });
      if (platform === "Darwin") {
        lines.push({ name: "idb (iOS Simulator input)", ok: found.has("idb=ok"), detail: found.has("idb=ok") ? "found" : "missing (optional: iOS Simulator stays view only)" });
      }
      lines.push({ name: "adb (Android)", ok: found.has("adb=ok"), detail: found.has("adb=ok") ? "found" : "missing" });
      lines.push({ name: "emulator", ok: found.has("emulator=ok"), detail: found.has("emulator=ok") ? "found" : "missing" });
      return { ok: true, lines };
    },
    async trust(hostId: string, key: { keyType: string; keyBase64: string }): Promise<boolean> {
      const host = (await load()).find((candidate) => candidate.id === hostId);
      if (!host) return false;
      await options.trustKey(host, key);
      return true;
    },
    /** Devices of every reachable host, labelled by host. A host that does not answer is skipped, never fatal. */
    async devices(): Promise<{ devices: MobileDeviceScreenDevice[]; notes: string[] }> {
      const devices: MobileDeviceScreenDevice[] = [];
      const notes: string[] = [];
      for (const host of await load()) {
        const label = host.alias;
        const ios = await exec(host, `${REMOTE_PATH}; xcrun simctl list devices -j 2>/dev/null`, 20_000, 4 * 1024 * 1024);
        if (ios.exitCode === 0) {
          for (const device of parseSimctlDeviceList(ios.stdout.toString("utf8"))) {
            if (device.platform !== "ios") continue;
            const ready = device.state === "booted";
            devices.push({ platform: "ios", id: remoteDeviceId(host.id, "ios", device.id), name: `${device.name} · ${label}`, available: ready, ...(ready ? {} : { reason: "The simulator is not booted." }) });
          }
        } else if (ios.timedOut || /Host key|Permission denied|Connection/iu.test(ios.stderr)) {
          notes.push(`${label}: ${sshFailure(ios)}`);
          continue;
        }
        const android = await exec(host, `${REMOTE_PATH}; adb devices 2>/dev/null`, 15_000, 256 * 1024);
        if (android.exitCode === 0) {
          for (const entry of parseAdbDevices(android.stdout.toString("utf8"))) {
            const ready = entry.state === "device";
            devices.push({ platform: "android", id: remoteDeviceId(host.id, "android", entry.serial), name: `${entry.serial} · ${label}`, available: ready, ...(ready ? {} : { reason: `The emulator is ${entry.state}.` }) });
          }
        }
      }
      return { devices, notes };
    },
    async capture(deviceId: string): Promise<MobileDeviceScreenCapture> {
      const parsed = parseRemoteDeviceId(deviceId);
      const host = parsed ? (await load()).find((candidate) => candidate.id === parsed.hostId) : undefined;
      if (!parsed || !host) return { ok: false, code: "invalid_request", message: "That host is not in the list." };
      if (parsed.platform === "ios" ? !isIosSimulatorUdid(parsed.id) : !androidSerial(parsed.id)) return { ok: false, code: "invalid_request", message: "Not a device id." };
      const remote = parsed.platform === "ios" ? `${REMOTE_PATH}; ${iosCapture(parsed.id.toUpperCase())}` : `${REMOTE_PATH}; adb -s '${parsed.id}' exec-out screencap -p`;
      const result = await exec(host, remote, 20_000, 16 * 1024 * 1024);
      if (result.exitCode !== 0 || result.stdout.length === 0) return { ok: false, code: "capture_failed", message: sshFailure(result) };
      return { ok: true, mimeType: "image/png", data: result.stdout.toString("base64"), capturedAt: Date.now() };
    },
    /** Android (`adb shell input`) and optional remote macOS iOS Simulator input (`idb ui` when present, else view only). */
    async input(deviceId: string, input: MobileDeviceScreenInput): Promise<MobileDeviceScreenInputResult> {
      const parsed = parseRemoteDeviceId(deviceId);
      const host = parsed ? (await load()).find((candidate) => candidate.id === parsed.hostId) : undefined;
      if (!parsed || !host) return { ok: false, code: "invalid_request", message: "That host is not in the list." };
      if (parsed.platform === "ios") {
        if (!isIosSimulatorUdid(parsed.id)) return { ok: false, code: "invalid_request", message: "Not a device id." };
        let words: string[] | null;
        try {
          words = iosIdbInputShellArgs(parsed.id, input);
        } catch {
          return { ok: false, code: "invalid_request", message: "That input is not valid." };
        }
        if (words === null) return { ok: false, code: "view_only", message: "That key is not supported on a remote iOS Simulator." };
        if (words.some((word) => !/^[A-Za-z0-9_.:-]+$/u.test(word))) return { ok: false, code: "invalid_request", message: "That input is not valid." };
        const result = await exec(
          host,
          `${REMOTE_PATH}; if command -v idb >/dev/null 2>&1; then idb ${words.join(" ")} && echo __ORVLET_IDB_OK__; else echo __ORVLET_NO_IDB__; fi`,
          10_000,
          64 * 1024,
        );
        const out = result.stdout.toString("utf8");
        if (result.exitCode === 0 && out.includes("__ORVLET_IDB_OK__")) return { ok: true };
        if (result.exitCode === 0) {
          return { ok: false, code: "view_only", message: "An iOS Simulator on another machine is view only: simctl has no input command." };
        }
        return { ok: false, code: "input_failed", message: sshFailure(result) };
      }
      if (!androidSerial(parsed.id)) return { ok: false, code: "invalid_request", message: "Not a device id." };
      let words: string[];
      try {
        words = androidScreenInputShellArgs(input);
      } catch {
        return { ok: false, code: "invalid_request", message: "That input is not valid." };
      }
      if (words.some((word) => !/^[A-Za-z0-9_.:-]+$/u.test(word))) return { ok: false, code: "invalid_request", message: "That input is not valid." };
      const result = await exec(host, `${REMOTE_PATH}; adb -s '${parsed.id}' shell ${words.join(" ")}`, 10_000, 64 * 1024);
      return result.exitCode === 0 ? { ok: true } : { ok: false, code: "input_failed", message: sshFailure(result) };
    },
    closeAll(): void {
      for (const set of active.values()) for (const controller of set) controller.abort();
      active.clear();
    },
    activeCommandCount: () => [...active.values()].reduce((sum, set) => sum + set.size, 0),
  };
}
export type DeviceHosts = ReturnType<typeof createDeviceHosts>;

/** Reads the host's key with `ssh-keyscan` and fingerprints it with `ssh-keygen`, without trusting it. */
async function defaultScanKey(host: DeviceHost): Promise<{ keyType: string; keyBase64: string; fingerprint: string } | null> {
  const scan = await runMobileDeviceCommand("/usr/bin/ssh-keyscan", ["-T", "8", "-p", String(host.port), "-t", "ed25519,ecdsa,rsa", host.alias], { timeoutMs: 12_000, maxStdoutBytes: 16 * 1024 });
  const line = scan.stdout.toString("utf8").split("\n").find((candidate) => candidate && !candidate.startsWith("#"));
  const fields = line?.trim().split(/\s+/u);
  if (!fields || fields.length < 3 || !/^[A-Za-z0-9@._-]+$/u.test(fields[1]!) || !/^[A-Za-z0-9+/]+={0,3}$/u.test(fields[2]!)) return null;
  const { createHash } = await import("node:crypto");
  const fingerprint = `SHA256:${createHash("sha256").update(Buffer.from(fields[2]!, "base64")).digest("base64").replace(/=+$/u, "")}`;
  return { keyType: fields[1]!, keyBase64: fields[2]!, fingerprint };
}
