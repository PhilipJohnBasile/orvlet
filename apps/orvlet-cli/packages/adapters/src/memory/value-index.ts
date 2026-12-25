// A deletable cache of memory notes' measured value (specs/agent-memory.md, "Idle-time
// consolidation by measured value"). The Markdown files and `.memory-state.json` are the source of
// truth; `rebuild` recreates every row from them, so deleting the database file loses nothing and
// changes no consolidation decision.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const MEMORY_VALUE_INDEX_FILE_NAME = ".memory-value-index.sqlite";

export interface MemoryValueRow {
  name: string;
  layer: string;
  salience: number;
  recallCount: number;
  updatedAtMs: number;
  value: number;
}

export class SqliteMemoryValueIndex {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS memory_value (name TEXT PRIMARY KEY, layer TEXT NOT NULL, salience REAL NOT NULL, recall_count INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, value REAL NOT NULL)",
    );
  }

  /** Replaces every row in one transaction, so a crash leaves the old or the new index, never a mix. */
  rebuild(rows: readonly MemoryValueRow[]): void {
    this.db.exec("BEGIN");
    try {
      this.db.exec("DELETE FROM memory_value");
      const insert = this.db.prepare("INSERT INTO memory_value VALUES (?, ?, ?, ?, ?, ?)");
      for (const row of rows) insert.run(row.name, row.layer, row.salience, row.recallCount, row.updatedAtMs, row.value);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  count(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM memory_value").get() as { n: number }).n;
  }

  /** The lowest-value notes first (ties by name), unpinned layers only. */
  lowestValue(limit: number): MemoryValueRow[] {
    const rows = this.db
      .prepare(
        "SELECT name, layer, salience, recall_count, updated_at_ms, value FROM memory_value WHERE layer NOT IN ('pinned', 'identity') ORDER BY value ASC, name ASC LIMIT ?",
      )
      .all(limit) as Array<{ name: string; layer: string; salience: number; recall_count: number; updated_at_ms: number; value: number }>;
    return rows.map((row) => ({
      name: row.name,
      layer: row.layer,
      salience: row.salience,
      recallCount: row.recall_count,
      updatedAtMs: row.updated_at_ms,
      value: row.value,
    }));
  }

  close(): void {
    this.db.close();
  }
}
