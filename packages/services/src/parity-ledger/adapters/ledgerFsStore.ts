// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Filesystem, SHA-256, containment, and hardened-Git adapter for Project Parity Ledger
 * (specs/project-parity-ledger.md). All paths stay strictly contained inside the workspace root.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { isPathInsideOrEqual, realPathStaysInside, realpathOrUndefined } from "@orvlet/shared/node";
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";
import type {
  ParityComparatorMapping,
  ParityComparatorProduct,
  ParityLedgerMeta,
  ParityPinnedFileCheck,
  ParityRow,
  ParitySourceAuditSnapshot,
  ParityVersion,
} from "@orvlet/shared/parity-ledger";
import type { ParityLedgerStorePort, StoredLedgerData } from "../app/ports.js";
import { decodeSourceAuditSnapshots, encodeSourceAuditSnapshots } from "../domain/bundleCodec.js";
import { buildDefaultMeta } from "../domain/templates.js";
import {
  EXPORT_GZIP_THRESHOLD_BYTES,
  renderStandaloneLedgerHtml,
  serializeExportPayloadJson,
  type ExportHtmlPayload,
} from "./exportHtml.js";
import { createParityLedgerSqliteCache } from "./ledgerSqliteCache.js";

const gzipAsync = promisify(gzip);

const DEFAULT_CANDIDATES: ReadonlyArray<{
  dir: string;
  kind: StoredLedgerData["sourceKind"];
}> = [
  { dir: ".orvlet/parity-ledger", kind: "orvlet-project" },
  { dir: "docs/parity-data", kind: "docs-parity-data" },
];

function sha256Buffer(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

async function resolveContainedPath(workspacePath: string, relativePath: string): Promise<{
  realWorkspace: string;
  absPath: string;
  normalizedRel: string;
}> {
  const cleaned = relativePath.trim().replace(/^\/+/, "");
  if (!cleaned || isAbsolute(relativePath) || cleaned.split(/[\\/]/).includes("..")) {
    throw new Error(`Path must stay relative to the workspace root: ${relativePath}`);
  }
  const realWorkspace = await realpathOrUndefined(workspacePath);
  if (!realWorkspace) {
    throw new Error("Workspace directory does not exist on disk.");
  }
  const absPath = resolve(realWorkspace, cleaned);
  if (!isPathInsideOrEqual(realWorkspace, absPath)) {
    throw new Error(`Path escapes workspace root: ${relativePath}`);
  }
  // Check existing ancestor chain for symlink escapes before writing or reading.
  let probe = absPath;
  while (probe !== realWorkspace) {
    const realProbe = await realpathOrUndefined(probe);
    if (realProbe) {
      if (!isPathInsideOrEqual(realWorkspace, realProbe)) {
        throw new Error(`Symlink escapes workspace root: ${relativePath}`);
      }
      break;
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return { realWorkspace, absPath, normalizedRel: relative(realWorkspace, absPath).split("\\").join("/") };
}

async function writeAtomicFile(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmpPath, content, "utf8");
  await rename(tmpPath, filePath);
}

async function readJsonOptional<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const text = await readFile(filePath, "utf8");
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

async function readSourceAuditsFromDir(absDir: string): Promise<ParitySourceAuditSnapshot[]> {
  const manifest = await readJsonOptional<{
    reviewShards?: Array<{ name?: string }>;
    files?: Record<string, unknown>;
  } | null>(join(absDir, "manifest.json"), null);
  const shardNames: string[] = [];
  if (manifest && Array.isArray(manifest.reviewShards) && manifest.reviewShards.length > 0) {
    for (const s of manifest.reviewShards) {
      if (s && typeof s.name === "string" && s.name.trim()) {
        shardNames.push(s.name.trim());
      }
    }
  } else if (manifest?.files && typeof manifest.files === "object") {
    const fileShards = Object.keys(manifest.files)
      .filter((key) => key.startsWith("implementation-reviews/"))
      .sort();
    shardNames.push(...fileShards);
  }
  if (shardNames.length === 0 && (await fileExists(join(absDir, "implementation-reviews", "part-001.json")))) {
    shardNames.push("implementation-reviews/part-001.json");
  }
  const combined: ParitySourceAuditSnapshot[] = [];
  for (const name of shardNames) {
    const absShard = resolve(absDir, name);
    if (!isPathInsideOrEqual(absDir, absShard)) continue;
    const items = await readJsonOptional<unknown[]>(absShard, []);
    if (Array.isArray(items)) combined.push(...decodeSourceAuditSnapshots(items));
  }
  return combined;
}

async function writeLedgerDirectory(absDir: string, data: StoredLedgerData): Promise<{ manifestPath: string }> {
  await mkdir(join(absDir, "implementation-reviews"), { recursive: true });
  const filesToWrite: Array<[string, string]> = [
    ["ledger.json", JSON.stringify(data.meta, null, 2) + "\n"],
    ["data.json", JSON.stringify(data.baseRows, null, 2) + "\n"],
    ["versions.json", JSON.stringify(data.versions, null, 2) + "\n"],
    ["comparator-inventory.json", JSON.stringify(data.comparators, null, 2) + "\n"],
    ["comparator-mappings.json", JSON.stringify(data.mappings, null, 2) + "\n"],
  ];
  const encodedReviews = encodeSourceAuditSnapshots(data.sourceAudits);
  const reviewContent = JSON.stringify(encodedReviews) + "\n";
  const reviewRel = "implementation-reviews/part-001.json";
  await writeAtomicFile(join(absDir, reviewRel), reviewContent);

  const fileHashes: Record<string, string> = {};
  for (const [name, content] of filesToWrite) {
    await writeAtomicFile(join(absDir, name), content);
    fileHashes[name] = sha256Buffer(content);
  }
  fileHashes[reviewRel] = sha256Buffer(reviewContent);

  const latestVersion = data.versions[data.versions.length - 1]?.id ?? "v1";
  const manifest = {
    schemaVersion: 1,
    dataVersion: latestVersion,
    files: fileHashes,
    reviewShards: [
      {
        name: reviewRel,
        bytes: Buffer.byteLength(reviewContent, "utf8"),
        sha256: fileHashes[reviewRel],
      },
    ],
  };
  const manifestPath = join(absDir, "manifest.json");
  await writeAtomicFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  return { manifestPath };
}

export interface CreateParityLedgerFsStoreOptions {
  /** Override SQLite read-cache directory, or pass null to disable cache (e.g. in tests). */
  cacheDir?: string | null;
}

export function createParityLedgerFsStore(options: CreateParityLedgerFsStoreOptions = {}): ParityLedgerStorePort {
  const sqliteCache =
    options.cacheDir === null ? null : createParityLedgerSqliteCache(options.cacheDir);

  return {
    async resolveExistingDir(workspacePath: string, overrideDir?: string) {
      if (overrideDir?.trim()) {
        const { absPath, normalizedRel } = await resolveContainedPath(workspacePath, overrideDir);
        const hasData = (await fileExists(join(absPath, "data.json"))) && (await fileExists(join(absPath, "versions.json")));
        if (!hasData) return null;
        const sourceKind: StoredLedgerData["sourceKind"] =
          normalizedRel === ".orvlet/parity-ledger"
            ? "orvlet-project"
            : normalizedRel === "docs/parity-data"
              ? "docs-parity-data"
              : "custom";
        return { ledgerDir: normalizedRel, sourceKind };
      }
      for (const candidate of DEFAULT_CANDIDATES) {
        try {
          const { absPath, normalizedRel } = await resolveContainedPath(workspacePath, candidate.dir);
          if ((await fileExists(join(absPath, "data.json"))) && (await fileExists(join(absPath, "versions.json")))) {
            return { ledgerDir: normalizedRel, sourceKind: candidate.kind };
          }
        } catch {
          // Ignore unreadable candidate and try next.
        }
      }
      return null;
    },

    async discoverLedgerFast(workspacePath, ledgerDir) {
      if (!sqliteCache) return null;
      try {
        const { absPath } = await resolveContainedPath(workspacePath, ledgerDir);
        const fingerprint = await sqliteCache.computeFingerprint(absPath);
        return await sqliteCache.readDiscovery(absPath, fingerprint);
      } catch {
        return null;
      }
    },

    async readLedger(workspacePath, ledgerDir, sourceKind) {
      const { absPath, normalizedRel } = await resolveContainedPath(workspacePath, ledgerDir);
      const fingerprint = sqliteCache ? await sqliteCache.computeFingerprint(absPath) : null;
      if (sqliteCache && fingerprint) {
        const cached = await sqliteCache.readSnapshot(absPath, fingerprint, normalizedRel, sourceKind);
        if (cached) return cached;
      }
      const baseRows = await readJsonOptional<ParityRow[]>(join(absPath, "data.json"), []);
      const versions = await readJsonOptional<ParityVersion[]>(join(absPath, "versions.json"), []);
      const comparators = await readJsonOptional<ParityComparatorProduct[]>(join(absPath, "comparator-inventory.json"), []);
      const mappings = await readJsonOptional<ParityComparatorMapping[]>(join(absPath, "comparator-mappings.json"), []);
      const sourceAudits = await readSourceAuditsFromDir(absPath);
      const existingMeta = await readJsonOptional<Partial<ParityLedgerMeta> | null>(join(absPath, "ledger.json"), null);
      const fallbackProjectName = basename(workspacePath) || "Project Parity Ledger";
      const inferredGroups: Record<string, string> = {};
      for (const row of baseRows) {
        if (row.g && !inferredGroups[row.g]) inferredGroups[row.g] = row.g;
      }
      const meta: ParityLedgerMeta = {
        ...buildDefaultMeta({
          projectName: existingMeta?.projectName || fallbackProjectName,
          ...(existingMeta?.subtitle ? { subtitle: existingMeta.subtitle } : {}),
          ...(existingMeta?.description ? { description: existingMeta.description } : {}),
          ...(existingMeta?.ownerLabel ? { ownerLabel: existingMeta.ownerLabel } : {}),
          groups: existingMeta?.groups ?? (Object.keys(inferredGroups).length > 0 ? inferredGroups : undefined),
          ...(existingMeta?.appAliases ? { appAliases: existingMeta.appAliases } : {}),
          ...(existingMeta?.appDisplayNames ? { appDisplayNames: existingMeta.appDisplayNames } : {}),
          now: new Date(),
        }),
        ...(existingMeta?.createdUTC ? { createdUTC: existingMeta.createdUTC } : {}),
        ...(existingMeta?.updatedUTC ? { updatedUTC: existingMeta.updatedUTC } : {}),
      };
      const loaded: StoredLedgerData = {
        ledgerDir: normalizedRel,
        sourceKind,
        meta,
        baseRows,
        versions,
        comparators,
        mappings,
        sourceAudits,
      };
      if (sqliteCache && fingerprint) {
        await sqliteCache.writeSnapshot(absPath, fingerprint, loaded);
      }
      return loaded;
    },

    async writeLedger(workspacePath, data) {
      const { absPath } = await resolveContainedPath(workspacePath, data.ledgerDir);
      await writeLedgerDirectory(absPath, data);
      if (sqliteCache) {
        const fingerprint = await sqliteCache.computeFingerprint(absPath);
        await sqliteCache.writeSnapshot(absPath, fingerprint, data);
      }
    },

    async hashWorkspaceFiles(workspacePath, relativePaths) {
      const realWorkspace = await realpathOrUndefined(workspacePath);
      if (!realWorkspace) throw new Error("Workspace directory does not exist.");
      const hashes: Record<string, string> = {};
      for (const rawPath of relativePaths) {
        const cleaned = rawPath.trim();
        if (!cleaned) continue;
        const { absPath, normalizedRel } = await resolveContainedPath(workspacePath, cleaned);
        const inside = await realPathStaysInside(realWorkspace, absPath);
        if (!inside) {
          throw new Error(`Pinned source file does not exist inside workspace: ${cleaned}`);
        }
        const bytes = await readFile(absPath);
        hashes[normalizedRel] = sha256Buffer(bytes);
      }
      return hashes;
    },

    async verifyWorkspaceFileHashes(workspacePath, expectedHashes) {
      const realWorkspace = await realpathOrUndefined(workspacePath);
      const results: ParityPinnedFileCheck[] = [];
      for (const [relPath, expectedSha256] of Object.entries(expectedHashes)) {
        if (!realWorkspace || isAbsolute(relPath) || relPath.split(/[\\/]/).includes("..")) {
          results.push({ path: relPath, expectedSha256, actualSha256: null, status: "outside-workspace" });
          continue;
        }
        const absPath = resolve(realWorkspace, relPath);
        if (!isPathInsideOrEqual(realWorkspace, absPath)) {
          results.push({ path: relPath, expectedSha256, actualSha256: null, status: "outside-workspace" });
          continue;
        }
        const realTarget = await realpathOrUndefined(absPath);
        if (!realTarget) {
          results.push({ path: relPath, expectedSha256, actualSha256: null, status: "missing" });
          continue;
        }
        if (!isPathInsideOrEqual(realWorkspace, realTarget)) {
          results.push({ path: relPath, expectedSha256, actualSha256: null, status: "outside-workspace" });
          continue;
        }
        try {
          const bytes = await readFile(realTarget);
          const actualSha256 = sha256Buffer(bytes);
          results.push({
            path: relPath,
            expectedSha256,
            actualSha256,
            status: actualSha256 === expectedSha256 ? "verified" : "drifted",
          });
        } catch {
          results.push({ path: relPath, expectedSha256, actualSha256: null, status: "missing" });
        }
      }
      return results;
    },

    async writeExportBundle(workspacePath, exportDir, data, exportedUTC) {
      const { absPath, normalizedRel } = await resolveContainedPath(workspacePath, exportDir);
      await mkdir(absPath, { recursive: true });
      const htmlPayload: ExportHtmlPayload = {
        meta: data.meta,
        baseRows: data.baseRows,
        versions: data.versions,
        comparators: data.comparators,
        mappings: data.mappings,
        sourceAudits: data.sourceAudits,
        exportedUTC,
      };
      const serialized = serializeExportPayloadJson(htmlPayload);
      const compressedPayloadBase64 =
        serialized.length >= EXPORT_GZIP_THRESHOLD_BYTES
          ? (await gzipAsync(Buffer.from(serialized, "utf8"), { level: 9 })).toString("base64")
          : undefined;
      const html = renderStandaloneLedgerHtml(
        htmlPayload,
        compressedPayloadBase64 ? { compressedPayloadBase64 } : undefined,
      );
      const htmlPath = join(absPath, "index.html");
      await writeAtomicFile(htmlPath, html);
      const dataDir = join(absPath, "parity-data");
      const { manifestPath } = await writeLedgerDirectory(dataDir, data);
      return {
        exportDir: normalizedRel,
        htmlPath: `${normalizedRel}/index.html`,
        dataDir: `${normalizedRel}/parity-data`,
        manifestPath: relative((await realpathOrUndefined(workspacePath)) ?? workspacePath, manifestPath)
          .split("\\")
          .join("/"),
      };
    },

    async readGitHead(workspacePath) {
      try {
        const result = await runHardenedGit(workspacePath, ["rev-parse", "HEAD"], {
          trust: "read",
          timeoutMs: 5_000,
        });
        if (result.exitCode !== 0) return null;
        const head = result.stdout.trim();
        return /^[0-9a-f]{7,64}$/i.test(head) ? head : null;
      } catch {
        return null;
      }
    },
  };
}
