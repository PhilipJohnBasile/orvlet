// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Site destinations (specs/user-owned-sites.md, "Destinations", "Publish, update and revoke"): a
// local folder, or the user's own server through the system OpenSSH `sftp` client in batch mode
// (argument arrays, no shell, strict host key checking).
import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, sep } from "node:path";
import { DomainError, sha256Text } from "../domain-workspace/store.js";
import { randomBase32 } from "./siteCrypto.js";

export interface FolderDestination {
  name: string;
  kind: "folder";
  folder: string;
  baseUrl?: string;
}
export interface SftpDestination {
  name: string;
  kind: "sftp";
  host: string;
  port: number;
  user: string;
  path: string;
  identityFile?: string;
  knownHosts?: string;
  sshConfig?: string;
  baseUrl?: string;
}
export type Destination = FolderDestination | SftpDestination;

export interface DeployFile {
  path: string;
  bytes: Buffer;
}
export interface DeployedFile {
  path: string;
  sha256: string;
  bytes: number;
}

const SAFE_REMOTE = /^\/[A-Za-z0-9._~/@+-]*$/u;
export const SAFE_FILE = /^[A-Za-z0-9._-]{1,128}$/u;

export function validateRemotePath(path: string): string {
  const normalized = posix.normalize(path);
  if (!SAFE_REMOTE.test(normalized) || normalized.split("/").includes("..")) {
    throw new DomainError("invalid_input", "--path must be an absolute remote folder of letters, digits and . _ ~ / @ + - only.");
  }
  return normalized.replace(/\/$/u, "") || "/";
}

export function linkFor(destination: Destination, siteDir: string): string {
  if (destination.baseUrl) return `${destination.baseUrl.replace(/\/+$/u, "")}/${siteDir}/`;
  return destination.kind === "folder" ? join(destination.folder, siteDir, "index.html") : `sftp://${destination.user}@${destination.host}:${destination.port}${destination.path}/${siteDir}/index.html`;
}

function sftpArgs(d: SftpDestination, batchFile: string): string[] {
  return [
    "-b", batchFile,
    "-P", String(d.port),
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "ConnectTimeout=20",
    ...(d.knownHosts ? ["-o", `UserKnownHostsFile=${d.knownHosts}`] : []),
    ...(d.identityFile ? ["-i", d.identityFile, "-o", "IdentitiesOnly=yes"] : []),
    ...(d.sshConfig ? ["-F", d.sshConfig] : []),
    "--",
    `${d.user}@${d.host}`,
  ];
}

async function runSftp(d: SftpDestination, commands: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-site-sftp-"));
  const batch = join(dir, "batch");
  await writeFile(batch, `${commands.join("\n")}\n`, { mode: 0o600 });
  try {
    return await new Promise<string>((done, fail) => {
      const child = spawn("sftp", sftpArgs(d, batch), { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
      child.stderr.on("data", (c: Buffer) => (out += c.toString("utf8")));
      const timer = setTimeout(() => child.kill("SIGTERM"), 300_000);
      child.once("error", (error) => {
        clearTimeout(timer);
        fail(new DomainError("invalid_input", `Could not run sftp: ${error.message}`));
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code === 0) return done(out);
        if (/Host key verification failed|No .* host key is known|REMOTE HOST IDENTIFICATION HAS CHANGED/u.test(out)) {
          return fail(new DomainError("refused", `The host key of ${d.host} is not in your known hosts (or changed). Connect once with ssh to check and accept it; Orvlet never accepts a host key on its own.`));
        }
        fail(new DomainError("invalid_input", `sftp to ${d.host} failed (exit ${code}): ${out.trim().split("\n").slice(-3).join(" ")}`));
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const q = (path: string) => `"${path}"`;

/** Uploads every file to a partial name and renames it over the old one (`index.html` last), then removes stale files. */
export async function deploy(destination: Destination, siteDir: string, files: DeployFile[], previous: readonly DeployedFile[]): Promise<DeployedFile[]> {
  for (const f of files) if (!SAFE_FILE.test(f.path)) throw new DomainError("invalid_input", `Unsafe file name ${f.path}.`);
  const ordered = [...files].sort((a, b) => (a.path === "index.html" ? 1 : b.path === "index.html" ? -1 : a.path.localeCompare(b.path)));
  const stale = previous.filter((p) => !files.some((f) => f.path === p.path));
  const result = ordered.map((f) => ({ path: f.path, sha256: sha256Text(f.bytes), bytes: f.bytes.length }));
  const partial = (name: string) => `.${name}.orvlet-partial-${randomBase32(8).toLowerCase()}`;
  if (destination.kind === "folder") {
    const root = await realpath(destination.folder).catch(() => {
      throw new DomainError("not_found", `The destination folder ${destination.folder} is missing.`);
    });
    const dir = join(root, siteDir);
    await mkdir(dir, { recursive: true, mode: 0o755 });
    for (const f of ordered) {
      const temp = join(dir, partial(f.path));
      await writeFile(temp, f.bytes, { mode: 0o644, flag: "wx" });
      await rename(temp, join(dir, f.path));
    }
    for (const s of stale) await removeIfUnchanged(dir, s);
    return result;
  }
  const remoteDir = `${destination.path === "/" ? "" : destination.path}/${siteDir}`;
  const staging = await mkdtemp(join(tmpdir(), "orvlet-site-stage-"));
  try {
    const commands = [`-mkdir ${q(destination.path)}`, `-mkdir ${q(remoteDir)}`];
    for (const f of ordered) {
      const local = join(staging, f.path);
      await writeFile(local, f.bytes, { mode: 0o600 });
      const temp = `${remoteDir}/${partial(f.path)}`;
      commands.push(`put ${q(local)} ${q(temp)}`, `chmod 644 ${q(temp)}`, `rename ${q(temp)} ${q(`${remoteDir}/${f.path}`)}`);
    }
    for (const s of stale) commands.push(`-rm ${q(`${remoteDir}/${s.path}`)}`);
    await runSftp(destination, commands);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return result;
}

/** A recorded file is removed only while it is still a regular file with the recorded SHA-256. */
async function removeIfUnchanged(dir: string, file: DeployedFile): Promise<"removed" | "changed" | "missing"> {
  const path = join(dir, file.path);
  try {
    const info = await lstat(path);
    if (!info.isFile()) return "changed";
    if (sha256Text(await readFile(path)) !== file.sha256) return "changed";
  } catch {
    return "missing";
  }
  await rm(path);
  return "removed";
}

export async function revokeDeployment(destination: Destination, siteDir: string, files: readonly DeployedFile[]): Promise<{ removed: string[]; kept: string[] }> {
  if (destination.kind === "folder") {
    const root = await realpath(destination.folder);
    const dir = join(root, siteDir);
    const real = await realpath(dir).catch(() => null);
    if (!real) return { removed: [], kept: [] };
    if (!real.startsWith(root + sep)) throw new DomainError("refused", "The site folder now points outside the destination; nothing was removed.");
    const removed: string[] = [];
    const kept: string[] = [];
    for (const f of files) {
      const outcome = await removeIfUnchanged(real, f);
      if (outcome === "removed") removed.push(f.path);
      else if (outcome === "changed") kept.push(f.path);
    }
    if ((await readdir(real)).length === 0) await rmdir(real);
    return { removed, kept };
  }
  const remoteDir = `${destination.path === "/" ? "" : destination.path}/${siteDir}`;
  await runSftp(destination, [...files.map((f) => `-rm ${q(`${remoteDir}/${f.path}`)}`), `-rmdir ${q(remoteDir)}`]);
  return { removed: files.map((f) => f.path), kept: [] };
}
