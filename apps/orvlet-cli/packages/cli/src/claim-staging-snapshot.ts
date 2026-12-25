// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Anti-TOCTOU on-disk staging snapshot loader and frozen-snapshot local import verifier for
 * `orvlet claim verify-hardened` (row #3417, specs/council-r2-wave-b1-cli-wiring.md).
 * Captures every regular non-symlink file once via O_NOFOLLOW + stat identity verification before
 * handing immutable bytes to `validateStagingSnapshot` (`@orvlet/shared/verifier-receipt-hardening`).
 */
import { constants } from "node:fs";
import { lstat, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, posix, resolve } from "node:path";
import { validatePreRegisteredCapsule, type FrozenStagingSnapshot } from "@orvlet/shared/verifier-receipt-hardening";

const MAX_STAGE_FILES = 4096;
const MAX_STAGE_TOTAL_BYTES = 128 * 1024 * 1024;

export interface LocalImportRequirement {
  readonly from: string;
  readonly target: string;
}

async function readRegularFileOnce(fullPath: string, rootReal: string): Promise<Uint8Array> {
  const handle = await open(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n) {
      throw new Error("staging-non-regular-or-hardlinked-file");
    }
    const resolved = await realpath(fullPath);
    if (resolved !== rootReal && !resolved.startsWith(`${rootReal}/`)) {
      throw new Error("staging-path-escape");
    }
    const size = Number(before.size);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_STAGE_TOTAL_BYTES) {
      throw new Error("staging-file-too-large");
    }
    const buf = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(buf, offset, size - offset, offset);
      if (bytesRead === 0) throw new Error("staging-file-truncated-during-capture");
      offset += bytesRead;
    }
    const after = await stat(fullPath, { bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.ctimeNs !== after.ctimeNs ||
      before.size !== after.size ||
      after.nlink !== 1n
    ) {
      throw new Error("staging-file-mutated-during-capture");
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } finally {
    await handle.close();
  }
}

/**
 * Recursively captures all files inside `stageDir` asynchronously with O_NOFOLLOW and TOCTOU checks.
 * Any symlink, hardlink, `.git` entry, or mid-read mutation fails closed.
 */
export async function captureStagingDirectory(
  baseDir: string,
  rawStageDir: string,
): Promise<{ ok: true; files: Map<string, Uint8Array> } | { ok: false; reason: string }> {
  const absDir = resolve(baseDir, rawStageDir);
  let rootReal: string;
  try {
    const info = await lstat(absDir);
    if (info.isSymbolicLink() || !info.isDirectory()) return { ok: false, reason: "invalid-staging-dir" };
    rootReal = await realpath(absDir);
  } catch {
    return { ok: false, reason: "unreadable-staging-dir" };
  }

  const files = new Map<string, Uint8Array>();
  let totalBytes = 0;

  async function walk(currentAbs: string, relPrefix: string): Promise<string | null> {
    const entries = (await readdir(currentAbs, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.name.toLowerCase() === ".git") return "invalid-staging-file";
      if (entry.isSymbolicLink()) return "staging-symlink-forbidden";
      const childAbs = join(currentAbs, entry.name);
      const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        const err = await walk(childAbs, childRel);
        if (err) return err;
      } else if (entry.isFile()) {
        if (files.size >= MAX_STAGE_FILES) return "staging-inventory-mismatch";
        try {
          const bytes = await readRegularFileOnce(childAbs, rootReal);
          totalBytes += bytes.byteLength;
          if (totalBytes > MAX_STAGE_TOTAL_BYTES) return "staging-snapshot-too-large";
          files.set(childRel, bytes);
        } catch (error) {
          return error instanceof Error ? error.message : "staging-capture-failed";
        }
      } else {
        return "invalid-staging-file";
      }
    }
    return null;
  }

  const err = await walk(rootReal, "");
  if (err) return { ok: false, reason: err };
  return { ok: true, files };
}

/** Builds a frozen-snapshot file map from inline UTF-8 `files`, optional `filesBase64`, and/or `stageDir`. */
export async function loadStagingSnapshotBytes(input: {
  readonly baseDir: string;
  readonly stageDir?: string;
  readonly utf8Files?: Readonly<Record<string, string>>;
  readonly base64Files?: Readonly<Record<string, string>>;
}): Promise<{ ok: true; files: Map<string, Uint8Array> } | { ok: false; reason: string }> {
  const files = new Map<string, Uint8Array>();
  if (input.stageDir) {
    const captured = await captureStagingDirectory(input.baseDir, input.stageDir);
    if (!captured.ok) return captured;
    for (const [k, v] of captured.files) files.set(k, v);
  }
  for (const [k, v] of Object.entries(input.utf8Files ?? {})) {
    files.set(k, Buffer.from(String(v), "utf8"));
  }
  for (const [k, v] of Object.entries(input.base64Files ?? {})) {
    if (typeof v !== "string") return { ok: false, reason: "invalid-staging-file" };
    files.set(k, Buffer.from(v, "base64"));
  }
  return { ok: true, files };
}

function candidatePathsForRelativeImport(fromPath: string, spec: string): string[] {
  const dir = dirname(fromPath);
  const joined = posix.normalize(dir === "." ? spec : `${dir}/${spec}`);
  if (joined.startsWith("../") || joined === "..") return [];
  if (/\.[A-Za-z0-9]+$/u.test(joined)) {
    const withoutJs = joined.replace(/\.js$/u, "");
    return [joined, `${withoutJs}.ts`, `${withoutJs}.mjs`, `${withoutJs}.js`];
  }
  return [`${joined}.ts`, `${joined}.js`, `${joined}.mjs`, `${joined}.py`, `${joined}/index.ts`, `${joined}/index.js`, `${joined}/__init__.py`];
}

/**
 * Verifies relative local imports inside a frozen staging snapshot using only `snapshot.read`
 * (never reading from the live filesystem after capture, preventing TOCTOU substitution).
 */
export function verifySnapshotLocalImports(
  snapshot: Pick<FrozenStagingSnapshot, "read" | "inventory">,
  entrypoints: readonly string[],
  requiredImports?: readonly LocalImportRequirement[],
): boolean {
  const available = new Set<string>();
  for (const [relPath] of snapshot.inventory()) available.add(relPath);

  for (const req of requiredImports ?? []) {
    if (!available.has(req.from) || !available.has(req.target)) return false;
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  for (const entry of entrypoints) {
    const raw = snapshot.read(entry);
    if (!raw) return false;
    const text = decoder.decode(raw);
    if (/\.(?:ts|tsx|js|mjs|cjs)$/u.test(entry)) {
      for (const match of text.matchAll(/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["'](\.[^"']+)["']/gu)) {
        const spec = match[1];
        if (!spec) continue;
        if (!candidatePathsForRelativeImport(entry, spec).some((p) => available.has(p))) return false;
      }
    } else if (entry.endsWith(".py")) {
      for (const match of text.matchAll(/^\s*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\s+/gmu)) {
        const dots = match[1] ?? ".";
        const mod = (match[2] ?? "").replaceAll(".", "/");
        const up = "../".repeat(Math.max(0, dots.length - 1));
        const spec = mod ? `${up}${mod}` : `${up}__init__.py`;
        if (!candidatePathsForRelativeImport(entry, spec).some((p) => available.has(p))) return false;
      }
    }
  }
  return true;
}

/**
 * Validates a standalone RFC-V02 `pre_registered_capsule` document for `orvlet claim validate`,
 * returning the CLI exit code (0 cleared, 1 failed).
 */
export async function runStandalonePreRegisteredCapsuleValidate(input: {
  readonly baseDir: string;
  readonly filePath: string;
  readonly parsed: unknown;
  readonly fileSha256: string;
  readonly json: boolean;
  readonly registeredSha256?: string;
  readonly verifiedHeadersFile?: string;
  readonly priorCapsuleFile?: string;
  readonly priorSha256?: string;
  readonly stdout: { write(chunk: string): unknown };
  readonly stderr: { write(chunk: string): unknown };
  readonly writeJsonError: (file: string | null, code: string, message: string) => void;
}): Promise<number> {
  let headersMap = new Map<string, string>();
  if (input.verifiedHeadersFile) {
    try {
      const raw = JSON.parse(await readFile(resolve(input.baseDir, input.verifiedHeadersFile), "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not-object");
      headersMap = new Map(Object.entries(raw as Record<string, string>));
    } catch {
      const msg = `Cannot read --verified-headers-file ${JSON.stringify(input.verifiedHeadersFile)}.`;
      if (input.json) input.writeJsonError(input.filePath, "invalid_verified_headers", msg);
      input.stderr.write(`${msg}\n`);
      return 1;
    }
  }
  let prior: { capsule: unknown; sha256: string } | undefined;
  if (input.priorCapsuleFile) {
    try {
      prior = {
        capsule: JSON.parse(await readFile(resolve(input.baseDir, input.priorCapsuleFile), "utf8")) as unknown,
        sha256: input.priorSha256 ?? "",
      };
    } catch {
      const msg = `Cannot read --prior-capsule-file ${JSON.stringify(input.priorCapsuleFile)}.`;
      if (input.json) input.writeJsonError(input.filePath, "invalid_prior_capsule", msg);
      input.stderr.write(`${msg}\n`);
      return 1;
    }
  }
  const hardened = validatePreRegisteredCapsule(input.parsed, input.registeredSha256 ?? "", headersMap, prior);
  if (input.json) {
    input.stdout.write(
      `${JSON.stringify(
        {
          status: hardened.ok ? "cleared" : "failed",
          capsule_sha256: hardened.ok ? hardened.sha256 : null,
          checks: { preRegisteredCapsule: hardened.ok },
          violations: hardened.ok ? [] : [{ code: hardened.reason, message: hardened.reason }],
          file: input.filePath,
          sha256: input.fileSha256,
          valid: hardened.ok,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    input.stdout.write(
      `${JSON.stringify(input.filePath)}: ${hardened.ok ? "CLEARED (pre_registered_capsule)" : `FAILED (${hardened.reason})`}.\n`,
    );
  }
  return hardened.ok ? 0 : 1;
}
