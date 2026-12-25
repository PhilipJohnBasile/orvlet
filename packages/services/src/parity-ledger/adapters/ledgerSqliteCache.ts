// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Disposable, fail-open local SQLite compressed read-cache & index for Project Parity Ledger
 * (specs/project-parity-ledger.md). Lives outside Git repos under ~/.orvlet/cache/parity-ledger/
 * and automatically refreshes whenever workspace ledger JSON files change.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { normalizeParityStatus, replayParityRowsAt } from "@orvlet/shared/parity-ledger";
import type { StoredLedgerData } from "../app/ports.js";
import { decodeSourceAuditSnapshots, encodeSourceAuditSnapshots } from "../domain/bundleCodec.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const require = createRequire(import.meta.url);

type SqliteDatabaseCtor = typeof import("node:sqlite").DatabaseSync;
let cachedDatabaseCtor: SqliteDatabaseCtor | null | undefined;

function getDatabaseSyncCtor(): SqliteDatabaseCtor | null {
  if (cachedDatabaseCtor !== undefined) return cachedDatabaseCtor;
  try {
    const mod = require("node:sqlite") as { DatabaseSync?: SqliteDatabaseCtor };
    cachedDatabaseCtor = typeof mod.DatabaseSync === "function" ? mod.DatabaseSync : null;
  } catch {
    cachedDatabaseCtor = null;
  }
  return cachedDatabaseCtor;
}

const CACHE_SCHEMA_SQL = `
PRAGMA journal_mode = DELETE;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS ledger_cache_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  fingerprint TEXT NOT NULL,
  project_name TEXT NOT NULL,
  data_version TEXT NOT NULL,
  row_count INTEGER NOT NULL,
  updated_utc TEXT NOT NULL,
  snapshot_gz BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS ledger_latest_rows (
  ledger_index INTEGER PRIMARY KEY,
  app TEXT NOT NULL,
  g TEXT NOT NULL,
  feature TEXT NOT NULL,
  status TEXT NOT NULL,
  size TEXT NOT NULL,
  changed_in TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_latest_rows_app ON ledger_latest_rows(app);
CREATE INDEX IF NOT EXISTS idx_ledger_latest_rows_status ON ledger_latest_rows(status);
CREATE TABLE IF NOT EXISTS ledger_versions_index (
  version_idx INTEGER PRIMARY KEY,
  version_id TEXT NOT NULL,
  date TEXT NOT NULL,
  title TEXT NOT NULL,
  added_count INTEGER NOT NULL,
  change_count INTEGER NOT NULL
);
`;

const FINGERPRINT_FILES = [
  "manifest.json",
  "ledger.json",
  "data.json",
  "versions.json",
  "comparator-inventory.json",
  "comparator-mappings.json",
  "implementation-reviews/part-001.json",
] as const;

export interface ParityLedgerSqliteCache {
  computeFingerprint(absLedgerDir: string): Promise<string>;
  readDiscovery(
    absLedgerDir: string,
    fingerprint: string,
  ): Promise<{ projectName: string; dataVersion: string; rowCount: number } | null>;
  readSnapshot(
    absLedgerDir: string,
    fingerprint: string,
    ledgerDir: string,
    sourceKind: StoredLedgerData["sourceKind"],
  ): Promise<StoredLedgerData | null>;
  writeSnapshot(absLedgerDir: string, fingerprint: string, data: StoredLedgerData): Promise<void>;
  dbPathFor(absLedgerDir: string): string;
}

interface SerializedCacheBlob {
  meta: StoredLedgerData["meta"];
  baseRows: StoredLedgerData["baseRows"];
  versions: StoredLedgerData["versions"];
  comparators: StoredLedgerData["comparators"];
  mappings: StoredLedgerData["mappings"];
  encodedSourceAudits: unknown[];
}

export function createParityLedgerSqliteCache(cacheDir?: string): ParityLedgerSqliteCache {
  const rootCacheDir = cacheDir ?? join(homedir(), ".orvlet", "cache", "parity-ledger");

  function dbPathFor(absLedgerDir: string): string {
    const hash = createHash("sha256").update(absLedgerDir).digest("hex").slice(0, 24);
    return join(rootCacheDir, `ledger-${hash}.sqlite`);
  }

  async function openDb(absLedgerDir: string, createIfMissing: boolean) {
    const DatabaseSync = getDatabaseSyncCtor();
    if (!DatabaseSync) return null;
    const dbPath = dbPathFor(absLedgerDir);
    if (createIfMissing) {
      await mkdir(rootCacheDir, { recursive: true });
    } else {
      try {
        const info = await stat(dbPath);
        if (!info.isFile()) return null;
      } catch {
        return null;
      }
    }
    const db = new DatabaseSync(dbPath, { timeout: 5_000 });
    if (createIfMissing) db.exec(CACHE_SCHEMA_SQL);
    return db;
  }

  return {
    dbPathFor,

    async computeFingerprint(absLedgerDir: string): Promise<string> {
      const h = createHash("sha256");
      for (const rel of FINGERPRINT_FILES) {
        const full = join(absLedgerDir, rel);
        try {
          const info = await stat(full);
          h.update(`${rel}:${info.size}:${Math.trunc(info.mtimeMs)}\n`);
        } catch {
          h.update(`${rel}:missing\n`);
        }
      }
      try {
        const manifestBytes = await readFile(join(absLedgerDir, "manifest.json"));
        h.update("manifest-bytes:");
        h.update(manifestBytes);
      } catch {
        // Manifest optional for custom dirs.
      }
      return h.digest("hex");
    },

    async readDiscovery(absLedgerDir, fingerprint) {
      let db: InstanceType<SqliteDatabaseCtor> | null = null;
      try {
        db = await openDb(absLedgerDir, false);
        if (!db) return null;
        const row = db
          .prepare(
            "SELECT fingerprint, project_name, data_version, row_count FROM ledger_cache_meta WHERE id = 1",
          )
          .get() as
          | { fingerprint?: string; project_name?: string; data_version?: string; row_count?: number }
          | undefined;
        if (!row || row.fingerprint !== fingerprint) return null;
        return {
          projectName: String(row.project_name ?? ""),
          dataVersion: String(row.data_version ?? "v1"),
          rowCount: Number(row.row_count ?? 0),
        };
      } catch {
        return null;
      } finally {
        try {
          db?.close();
        } catch {
          // Ignore close errors on disposable cache.
        }
      }
    },

    async readSnapshot(absLedgerDir, fingerprint, ledgerDir, sourceKind) {
      let db: InstanceType<SqliteDatabaseCtor> | null = null;
      let gzBytes: Uint8Array | null = null;
      try {
        db = await openDb(absLedgerDir, false);
        if (!db) return null;
        const row = db
          .prepare("SELECT fingerprint, snapshot_gz FROM ledger_cache_meta WHERE id = 1")
          .get() as { fingerprint?: string; snapshot_gz?: Uint8Array } | undefined;
        if (!row || row.fingerprint !== fingerprint || !row.snapshot_gz) return null;
        gzBytes = row.snapshot_gz;
      } catch {
        return null;
      } finally {
        try {
          db?.close();
        } catch {
          // Ignore close errors.
        }
      }
      try {
        const jsonBuf = await gunzipAsync(Buffer.from(gzBytes));
        const parsed = JSON.parse(jsonBuf.toString("utf8")) as SerializedCacheBlob;
        return {
          ledgerDir,
          sourceKind,
          meta: parsed.meta,
          baseRows: parsed.baseRows,
          versions: parsed.versions,
          comparators: parsed.comparators,
          mappings: parsed.mappings,
          sourceAudits: decodeSourceAuditSnapshots(parsed.encodedSourceAudits),
        };
      } catch {
        return null;
      }
    },

    async writeSnapshot(absLedgerDir, fingerprint, data) {
      const latestIdx = Math.max(0, data.versions.length - 1);
      const latestRows = replayParityRowsAt(data.baseRows, data.versions, latestIdx);
      const latestVersionId = data.versions[latestIdx]?.id ?? "v1";
      const payload: SerializedCacheBlob = {
        meta: data.meta,
        baseRows: data.baseRows,
        versions: data.versions,
        comparators: data.comparators,
        mappings: data.mappings,
        encodedSourceAudits: encodeSourceAuditSnapshots(data.sourceAudits),
      };
      const compressed = await gzipAsync(Buffer.from(JSON.stringify(payload), "utf8"), { level: 6 });

      let db: InstanceType<SqliteDatabaseCtor> | null = null;
      try {
        db = await openDb(absLedgerDir, true);
        if (!db) return;
        db.exec("BEGIN IMMEDIATE");
        try {
          db.prepare(
            `INSERT INTO ledger_cache_meta (id, fingerprint, project_name, data_version, row_count, updated_utc, snapshot_gz)
             VALUES (1, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               fingerprint = excluded.fingerprint,
               project_name = excluded.project_name,
               data_version = excluded.data_version,
               row_count = excluded.row_count,
               updated_utc = excluded.updated_utc,
               snapshot_gz = excluded.snapshot_gz`,
          ).run(
            fingerprint,
            data.meta.projectName,
            latestVersionId,
            latestRows.length,
            data.meta.updatedUTC,
            compressed,
          );
          db.exec("DELETE FROM ledger_latest_rows; DELETE FROM ledger_versions_index;");
          const insertRow = db.prepare(
            "INSERT INTO ledger_latest_rows (ledger_index, app, g, feature, status, size, changed_in) VALUES (?, ?, ?, ?, ?, ?, ?)",
          );
          for (const r of latestRows) {
            insertRow.run(
              r.ledgerIndex,
              String(r.app ?? ""),
              String(r.g ?? ""),
              String(r.feature ?? ""),
              normalizeParityStatus(r.status),
              String(r.size ?? ""),
              String(r.changedIn ?? ""),
            );
          }
          const insertVer = db.prepare(
            "INSERT INTO ledger_versions_index (version_idx, version_id, date, title, added_count, change_count) VALUES (?, ?, ?, ?, ?, ?)",
          );
          data.versions.forEach((v, idx) => {
            insertVer.run(
              idx,
              String(v.id ?? ""),
              String(v.date ?? ""),
              String(v.title ?? ""),
              v.added?.length ?? 0,
              v.changes?.length ?? 0,
            );
          });
          db.exec("COMMIT");
        } catch {
          try {
            db.exec("ROLLBACK");
          } catch {
            // Ignore rollback errors.
          }
        }
      } catch {
        // Disposable cache: ignore write errors so canonical JSON always succeeds.
      } finally {
        try {
          db?.close();
        } catch {
          // Ignore close errors.
        }
      }
    },
  };
}
