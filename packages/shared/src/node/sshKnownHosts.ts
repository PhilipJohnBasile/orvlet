/**
 * OpenSSH known_hosts reading and Orvlet's own host key store (specs/ssh-host-key-verification.md).
 *
 * System and user files are only ever read. Orvlet's store is the only file written, always under a
 * file lock with an atomic replace.
 */
import { createHash, createHmac } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  formatSshKnownHostName,
  isValidSshHostName,
  type SshConfirmedHostKey,
  type SshHostKeyProblem,
  type SshKnownHostsSource,
} from "../sshHostKeyPrompt.js";
import { atomicWritePrivateTextFile, withFileLock } from "./privateFilePersistence.js";

export interface KnownHostsEntry {
  source: SshKnownHostsSource;
  path: string;
  line: number;
  marker: "revoked" | "cert-authority" | null;
  /** Comma-separated host patterns, or one hashed `|1|salt|hmac` name. */
  hosts: string;
  keyType: string;
  /** Base64 public key blob. */
  keyBase64: string;
}

export interface KnownHostsFile {
  source: SshKnownHostsSource;
  path: string;
}

/** Reads the key type (the first SSH string) from a public key blob. */
export function readSshKeyType(blob: Buffer): string {
  if (blob.length < 4) return "unknown";
  const length = blob.readUInt32BE(0);
  if (length <= 0 || length > 64 || blob.length < 4 + length) return "unknown";
  return blob.subarray(4, 4 + length).toString("latin1");
}

/** `SHA256:` + unpadded base64 of the blob's SHA-256, as OpenSSH prints fingerprints. */
export function sshKeyFingerprint(blob: Buffer): string {
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/u, "")}`;
}

export function parseKnownHosts(text: string, file: KnownHostsFile): KnownHostsEntry[] {
  const entries: KnownHostsEntry[] = [];
  text.split(/\r?\n/u).forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) return;
    const fields = line.split(/\s+/u);
    let marker: KnownHostsEntry["marker"] = null;
    if (fields[0]?.startsWith("@")) {
      const name = fields.shift();
      if (name === "@revoked") marker = "revoked";
      else if (name === "@cert-authority") marker = "cert-authority";
      else return;
    }
    const [hosts, keyType, keyBase64] = fields;
    if (!hosts || !keyType || !keyBase64 || !/^[A-Za-z0-9+/]+={0,3}$/u.test(keyBase64)) return;
    entries.push({ source: file.source, path: file.path, line: index + 1, marker, hosts, keyType, keyBase64 });
  });
  return entries;
}

function wildcardMatch(pattern: string, value: string): boolean {
  const regex = new RegExp(
    `^${pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*").replace(/\?/gu, ".")}$`,
    "u",
  );
  return regex.test(value);
}

/** OpenSSH host matching for one entry: hashed names, patterns, wildcards and negation. */
export function knownHostsEntryMatches(hosts: string, host: string, port: number): boolean {
  const name = formatSshKnownHostName(host, port);
  if (hosts.startsWith("|1|")) {
    const [, , salt, hash] = hosts.split("|");
    if (!salt || !hash) return false;
    const digest = createHmac("sha1", Buffer.from(salt, "base64")).update(name).digest("base64");
    return digest === hash;
  }
  let matched = false;
  for (const rawPattern of hosts.toLowerCase().split(",")) {
    const negated = rawPattern.startsWith("!");
    const pattern = negated ? rawPattern.slice(1) : rawPattern;
    if (!pattern || !wildcardMatch(pattern, name)) continue;
    if (negated) return false;
    matched = true;
  }
  return matched;
}

/** The files Orvlet reads, system first; the Orvlet store last. */
export function defaultKnownHostsFiles(orvletStorePath: string, home = process.env.HOME?.trim() || homedir()): KnownHostsFile[] {
  return [
    { source: "system", path: "/etc/ssh/ssh_known_hosts" },
    { source: "system", path: "/etc/ssh/ssh_known_hosts2" },
    { source: "user", path: join(home, ".ssh", "known_hosts") },
    { source: "user", path: join(home, ".ssh", "known_hosts2") },
    { source: "orvlet", path: orvletStorePath },
  ];
}

export type HostKeyVerdict =
  | { status: "trusted"; stored: boolean }
  | { status: "refused"; problem: SshHostKeyProblem };

const HOST_KEY_ALGORITHMS_BY_KEY_TYPE: Record<string, string[]> = {
  "ssh-ed25519": ["ssh-ed25519"],
  "ecdsa-sha2-nistp256": ["ecdsa-sha2-nistp256"],
  "ecdsa-sha2-nistp384": ["ecdsa-sha2-nistp384"],
  "ecdsa-sha2-nistp521": ["ecdsa-sha2-nistp521"],
  "ssh-rsa": ["rsa-sha2-512", "rsa-sha2-256", "ssh-rsa"],
};

export interface SshKnownHostsOptions {
  /** Orvlet's own store (written); normally `<Orvlet data root>/ssh/known_hosts`. */
  orvletStorePath: string;
  /** Read-only files; defaults to the system and user files (`defaultKnownHostsFiles`). */
  readOnlyFiles?: KnownHostsFile[];
}

export class SshKnownHosts {
  readonly orvletStorePath: string;
  private readonly readOnlyFiles: KnownHostsFile[];

  constructor(options: SshKnownHostsOptions) {
    this.orvletStorePath = options.orvletStorePath;
    this.readOnlyFiles = (options.readOnlyFiles ?? defaultKnownHostsFiles(options.orvletStorePath)).filter(
      (file) => file.source !== "orvlet",
    );
  }

  private async readFileEntries(file: KnownHostsFile): Promise<KnownHostsEntry[]> {
    let text: string;
    try {
      text = await readFile(file.path, "utf8");
    } catch {
      return [];
    }
    return parseKnownHosts(text, file);
  }

  /** Entries for this host from every file (read fresh on each call). */
  async lookup(host: string, port: number): Promise<KnownHostsEntry[]> {
    const files = [...this.readOnlyFiles, { source: "orvlet" as const, path: this.orvletStorePath }];
    const all = (await Promise.all(files.map((file) => this.readFileEntries(file)))).flat();
    return all.filter((entry) => entry.marker !== "cert-authority" && knownHostsEntryMatches(entry.hosts, host, port));
  }

  /** Host key algorithms to offer first so the server presents a key type we already know. */
  async preferredHostKeyAlgorithms(host: string, port: number): Promise<string[]> {
    const entries = await this.lookup(host, port);
    const algorithms: string[] = [];
    for (const entry of entries) {
      if (entry.marker) continue;
      for (const algorithm of HOST_KEY_ALGORITHMS_BY_KEY_TYPE[entry.keyType] ?? []) {
        if (!algorithms.includes(algorithm)) algorithms.push(algorithm);
      }
    }
    return algorithms;
  }

  /**
   * Decides whether a presented key may be used. `confirmed` is the user's one-shot answer to an
   * unknown-host prompt; it is honoured only for an unknown host and only for the exact fingerprint.
   */
  async verify(host: string, port: number, blob: Buffer, confirmed: readonly SshConfirmedHostKey[] = []): Promise<HostKeyVerdict> {
    if (!isValidSshHostName(host)) throw new Error(`Refused the host name ${JSON.stringify(host)}: it contains known_hosts pattern characters.`);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid SSH port ${port}`);
    const keyBase64 = blob.toString("base64");
    const keyType = readSshKeyType(blob);
    const fingerprint = sshKeyFingerprint(blob);
    const base = { host: host.trim().toLowerCase(), port, keyType, fingerprint };
    const entries = await this.lookup(host, port);
    const describe = (entry: KnownHostsEntry) => ({
      source: entry.source,
      path: entry.path,
      line: entry.line,
      keyType: entry.keyType,
      fingerprint: sshKeyFingerprint(Buffer.from(entry.keyBase64, "base64")),
    });
    const revoked = entries.find((entry) => entry.marker === "revoked" && entry.keyBase64 === keyBase64);
    if (revoked) return { status: "refused", problem: { ...base, kind: "revoked", conflict: describe(revoked) } };
    const known = entries.filter((entry) => entry.marker === null);
    if (known.some((entry) => entry.keyBase64 === keyBase64)) return { status: "trusted", stored: false };
    if (known.length > 0) {
      const conflict = known.find((entry) => entry.keyType === keyType) ?? known[0]!;
      return { status: "refused", problem: { ...base, kind: "changed", conflict: describe(conflict) } };
    }
    const answer = confirmed.find(
      (item) => item.host.trim().toLowerCase() === base.host && item.port === port && item.fingerprint === fingerprint,
    );
    if (!answer) return { status: "refused", problem: { ...base, kind: "unknown" } };
    await this.trust(host, port, keyType, keyBase64);
    return { status: "trusted", stored: true };
  }

  /** Adds a key to Orvlet's store (never to a read-only file). */
  async trust(host: string, port: number, keyType: string, keyBase64: string): Promise<void> {
    // Stored names must never act as patterns (",", "*", "?", "!") or split the line (whitespace).
    if (!isValidSshHostName(host)) throw new Error(`Refused to store a key for the host name ${JSON.stringify(host)}.`);
    if (!/^[A-Za-z0-9@._-]+$/u.test(keyType) || !/^[A-Za-z0-9+/]+={0,3}$/u.test(keyBase64)) throw new Error("Refused to store a malformed host key.");
    const line = `${formatSshKnownHostName(host, port)} ${keyType} ${keyBase64}`;
    await this.updateStore((lines) => (lines.includes(line) ? lines : [...lines, line]));
  }

  /** Removes every line for this host from Orvlet's store. Returns how many were removed. */
  async forget(host: string, port: number): Promise<number> {
    let removed = 0;
    await this.updateStore((lines) =>
      lines.filter((line) => {
        const entry = parseKnownHosts(line, { source: "orvlet", path: this.orvletStorePath })[0];
        const matches = entry !== undefined && knownHostsEntryMatches(entry.hosts, host, port);
        if (matches) removed += 1;
        return !matches;
      }),
    );
    return removed;
  }

  private async updateStore(change: (lines: string[]) => string[]): Promise<void> {
    const directory = dirname(this.orvletStorePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700).catch(() => undefined);
    await withFileLock(this.orvletStorePath, async () => {
      let text = "";
      try {
        text = await readFile(this.orvletStorePath, "utf8");
      } catch {
        text = "";
      }
      const lines = text.split(/\r?\n/u).filter((line) => line.trim().length > 0);
      const next = change(lines);
      if (next === lines) return;
      await atomicWritePrivateTextFile(this.orvletStorePath, next.length > 0 ? `${next.join("\n")}\n` : "");
    });
  }
}

export type { SshConfirmedHostKey };
