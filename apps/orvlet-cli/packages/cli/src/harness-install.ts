// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pinned, checksum-verified OpenCode and Pi harness install (ledger row 2270, specs/harness-install.md).
// Nothing is downloaded until the caller's approval callback says yes; an OpenCode archive whose SHA-256
// differs from the pin is deleted and never run; Pi installs only the pinned version from a lockfile
// with `npm ci --ignore-scripts`. Reimplemented from the row's observed behaviour; no code copied.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PI_PACKAGE_JSON, PI_PACKAGE_LOCK } from "./harness-pi-lock.js";

export interface PinnedArchive {
  version: string;
  url: string;
  bytes: number;
  sha256: string;
}

export const OPENCODE_PIN: PinnedArchive = {
  version: "1.19.4",
  url: "https://registry.npmjs.org/opencode-darwin-arm64/-/opencode-darwin-arm64-1.19.4.tgz",
  bytes: 63_822_755,
  sha256: "79e4e8fc2b461d9ed2141a41b128b82120b590ff50276878a6ae3ab26c2fa12b",
};
export const PI_PIN_VERSION = "1.4.0";

export class HarnessInstallRefusal extends Error {}

export interface HarnessInstallDeps {
  /** Asks the user; the download starts only on `true`. */
  approve: (question: string) => Promise<boolean>;
  fetch?: typeof fetch;
  /** Runs a command; defaults to a real spawn. */
  run?: (file: string, args: string[], cwd: string) => Promise<number>;
  log?: (line: string) => void;
}

function sha256(buffer: Uint8Array): string {
  return createHash("sha256").update(buffer).digest("hex");
}

async function runProcess(file: string, args: string[], cwd: string): Promise<number> {
  return await new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, stdio: "ignore" });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function exists(path: string): Promise<boolean> {
  return await stat(path).then(() => true, () => false);
}

/** `<base>/harness-bin/opencode/<version>/opencode`, installing the pinned build first when it is missing. */
export async function ensureOpenCode(base: string, deps: HarnessInstallDeps, pin: PinnedArchive = OPENCODE_PIN): Promise<string> {
  const dir = join(base, "harness-bin", "opencode", pin.version);
  const binary = join(dir, "opencode");
  const record = join(dir, ".verified.json");
  if (await exists(binary) && await exists(record)) {
    const saved = JSON.parse(await readFile(record, "utf8")) as { sha256?: string };
    if (saved.sha256 === pin.sha256) return binary;
  }
  const mb = (pin.bytes / 1_000_000).toFixed(0);
  if (!(await deps.approve(`Download OpenCode ${pin.version} (${mb} MB) from ${pin.url}?`))) {
    throw new HarnessInstallRefusal("OpenCode was not downloaded because the download was not approved.");
  }
  const response = await (deps.fetch ?? fetch)(pin.url);
  if (!response.ok) throw new HarnessInstallRefusal(`OpenCode download failed with HTTP ${response.status}.`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const actual = sha256(bytes);
  if (actual !== pin.sha256) {
    throw new HarnessInstallRefusal(`The OpenCode archive does not match the pinned SHA-256 (expected ${pin.sha256}, received ${actual}); it was discarded and not run.`);
  }
  const staging = `${dir}.staging-${process.pid}`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true, mode: 0o700 });
  try {
    const archive = join(staging, "opencode.tgz");
    await writeFile(archive, bytes);
    const code = await (deps.run ?? runProcess)("/usr/bin/tar", ["-xzf", archive, "-C", staging, "--strip-components=2", "package/bin/opencode"], staging);
    if (code !== 0 || !(await exists(join(staging, "opencode")))) throw new HarnessInstallRefusal("OpenCode could not be unpacked from the verified archive.");
    await rm(archive);
    await chmod(join(staging, "opencode"), 0o755);
    await writeFile(join(staging, ".verified.json"), `${JSON.stringify({ version: pin.version, sha256: actual, url: pin.url })}\n`);
    await rm(dir, { recursive: true, force: true });
    await mkdir(join(base, "harness-bin", "opencode"), { recursive: true, mode: 0o700 });
    await rename(staging, dir);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  deps.log?.(`OpenCode ${pin.version} verified (SHA-256 ${actual}) and installed in ${dir}`);
  return binary;
}

/** `<base>/harness-bin/pi/<version>/node_modules/.bin/pi`, installed only from the lockfile with `npm ci`. */
export async function ensurePi(base: string, deps: HarnessInstallDeps): Promise<string> {
  const dir = join(base, "harness-bin", "pi", PI_PIN_VERSION);
  const binary = join(dir, "node_modules", ".bin", "pi");
  const lockSha = sha256(new TextEncoder().encode(PI_PACKAGE_LOCK));
  const record = join(dir, ".verified.json");
  if (await exists(binary) && await exists(record)) {
    const saved = JSON.parse(await readFile(record, "utf8")) as { lockSha256?: string };
    if (saved.lockSha256 === lockSha) return binary;
  }
  if (!(await deps.approve(`Install Pi ${PI_PIN_VERSION} and its locked dependencies with npm?`))) {
    throw new HarnessInstallRefusal("Pi was not installed because the install was not approved.");
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, "package.json"), PI_PACKAGE_JSON);
  await writeFile(join(dir, "package-lock.json"), PI_PACKAGE_LOCK);
  const code = await (deps.run ?? runProcess)("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], dir);
  if (code !== 0 || !(await exists(binary))) throw new HarnessInstallRefusal(`npm ci failed for Pi ${PI_PIN_VERSION} (exit ${code}); nothing was run.`);
  await writeFile(record, `${JSON.stringify({ version: PI_PIN_VERSION, lockSha256: lockSha })}\n`);
  deps.log?.(`Pi ${PI_PIN_VERSION} installed from the lockfile in ${dir}`);
  return binary;
}
