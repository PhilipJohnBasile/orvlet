// Evaluation results database (specs/evaluations.md, "Host service and results"). The Local
// Host's evaluation service is its only writer.
import { mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import {
  evaluationAssertionOutcomeSchema,
  evaluationResultStatusSchema,
  type EvaluationResult,
  type EvaluationRunDetail,
  type EvaluationRunStatus,
  type EvaluationRunSummary,
} from "@orvlet/shared/evaluations";
import { z } from "zod";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
export type Database = InstanceType<typeof DatabaseSync>;

// Frozen once released: the checksum input of migration "0001_evaluations".
const EVALUATIONS_SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS evaluation_runs (
  run_id TEXT PRIMARY KEY,
  workspace_key TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  cases_json TEXT NOT NULL,
  models_json TEXT NOT NULL,
  parallel INTEGER NOT NULL DEFAULT 0,
  passed INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  host_pid INTEGER
);
CREATE INDEX IF NOT EXISTS idx_evaluation_runs_workspace
  ON evaluation_runs(workspace_key, started_at DESC);
CREATE TABLE IF NOT EXISTS evaluation_results (
  run_id TEXT NOT NULL REFERENCES evaluation_runs(run_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  case_name TEXT NOT NULL,
  case_file TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER,
  cost_usd REAL,
  session_id TEXT,
  transcript_path TEXT,
  assertions_json TEXT NOT NULL,
  error TEXT,
  PRIMARY KEY (run_id, seq)
);
`;

// Judges, their scores and improvement proposals (specs/post-run-model-scorers.md,
// specs/failure-cohort-proposals.md). Frozen once released.
const EVALUATIONS_SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS evaluation_scorers (
  scorer_id TEXT PRIMARY KEY,
  workspace_key TEXT NOT NULL,
  name TEXT NOT NULL,
  config_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (workspace_key, name)
);
CREATE TABLE IF NOT EXISTS evaluation_scores (
  run_id TEXT NOT NULL REFERENCES evaluation_runs(run_id) ON DELETE CASCADE,
  result_seq INTEGER NOT NULL,
  scorer_id TEXT NOT NULL,
  scorer_name TEXT NOT NULL,
  judge_model TEXT NOT NULL,
  status TEXT NOT NULL,
  score REAL,
  scale_min INTEGER NOT NULL,
  scale_max INTEGER NOT NULL,
  passed INTEGER,
  reasoning TEXT,
  error TEXT,
  scored_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, result_seq, scorer_id)
);
CREATE TABLE IF NOT EXISTS evaluation_proposals (
  proposal_id TEXT PRIMARY KEY,
  workspace_key TEXT NOT NULL,
  cohort_key TEXT NOT NULL,
  signature TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  rationale TEXT NOT NULL,
  change_text TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_evaluation_proposals_workspace
  ON evaluation_proposals(workspace_key, created_at DESC);
`;

// Row 2730: the hard failures behind a capped judge score. Frozen once released.
const EVALUATIONS_SCHEMA_V3 = `
ALTER TABLE evaluation_scores ADD COLUMN hard_failures TEXT;
`;

const MIGRATIONS = [
  { id: "0001_evaluations", sql: EVALUATIONS_SCHEMA_V1 },
  { id: "0002_evaluation_scoring", sql: EVALUATIONS_SCHEMA_V2 },
  { id: "0003_evaluation_hard_failures", sql: EVALUATIONS_SCHEMA_V3 },
] as const;

interface RunRow {
  run_id: string;
  workspace_key: string;
  status: string;
  started_at: number;
  finished_at: number | null;
  cases_json: string;
  models_json: string;
  parallel: number;
  passed: number;
  total: number;
  error: string | null;
}

interface ResultRow {
  case_name: string;
  case_file: string;
  model: string;
  status: string;
  duration_ms: number;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  cost_usd: number | null;
  session_id: string | null;
  transcript_path: string | null;
  assertions_json: string;
  error: string | null;
}

const stringListSchema = z.array(z.string());
const RUN_STATUSES: readonly EvaluationRunStatus[] = ["running", "finished", "cancelled", "error"];

function parseStringList(text: string): string[] {
  try {
    return stringListSchema.parse(JSON.parse(text));
  } catch {
    return [];
  }
}

function toSummary(row: RunRow): EvaluationRunSummary {
  return {
    runId: row.run_id,
    workspaceKey: row.workspace_key,
    status: (RUN_STATUSES as readonly string[]).includes(row.status)
      ? (row.status as EvaluationRunStatus)
      : "error",
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    cases: parseStringList(row.cases_json),
    models: parseStringList(row.models_json),
    parallel: row.parallel === 1,
    passed: row.passed,
    total: row.total,
    error: row.error,
  };
}

function toResult(row: ResultRow): EvaluationResult {
  let assertions: EvaluationResult["assertions"] = [];
  try {
    assertions = z.array(evaluationAssertionOutcomeSchema).parse(JSON.parse(row.assertions_json));
  } catch {
    assertions = [];
  }
  const status = evaluationResultStatusSchema.safeParse(row.status);
  return {
    caseName: row.case_name,
    caseFile: row.case_file,
    model: row.model,
    status: status.success ? status.data : "error",
    durationMs: row.duration_ms,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    totalTokens: row.total_tokens,
    costUsd: row.cost_usd,
    sessionId: row.session_id,
    transcriptPath: row.transcript_path,
    assertions,
    ...(row.error ? { error: row.error } : {}),
  };
}

export class EvaluationResultsRepo {
  private db: Database | null = null;

  constructor(private readonly dbPath: string) {}

  /** The migrated connection, for the judge and proposal tables (evaluationInsightsRepo.ts). */
  connection(): Database {
    return this.database();
  }

  private database(): Database {
    if (this.db) return this.db;
    mkdirSync(dirname(this.dbPath), { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS evaluations_schema_migration (
        id TEXT PRIMARY KEY, checksum TEXT NOT NULL, time_applied INTEGER NOT NULL)`);
      for (const migration of MIGRATIONS) {
        const checksum = createHash("sha256").update(migration.sql).digest("hex");
        const applied = db
          .prepare("SELECT checksum FROM evaluations_schema_migration WHERE id = ?")
          .get(migration.id) as { checksum: string } | undefined;
        if (applied) {
          if (applied.checksum !== checksum) {
            throw new Error(`Evaluation database migration checksum mismatch: ${migration.id}`);
          }
          continue;
        }
        db.exec(migration.sql);
        db.prepare("INSERT INTO evaluations_schema_migration VALUES (?, ?, ?)").run(
          migration.id,
          checksum,
          Date.now(),
        );
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      db.close();
      throw error;
    }
    this.db = db;
    return db;
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  insertRun(run: {
    runId: string;
    workspaceKey: string;
    workspacePath: string;
    startedAt: number;
    cases: readonly string[];
    models: readonly string[];
    parallel: boolean;
  }): void {
    this.database()
      .prepare(
        `INSERT INTO evaluation_runs
          (run_id, workspace_key, workspace_path, status, started_at, cases_json, models_json, parallel, host_pid)
        VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
      )
      .run(
        run.runId,
        run.workspaceKey,
        run.workspacePath,
        run.startedAt,
        JSON.stringify(run.cases),
        JSON.stringify(run.models),
        run.parallel ? 1 : 0,
        process.pid,
      );
  }

  addResult(runId: string, result: EvaluationResult): void {
    const db = this.database();
    const next = db
      .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM evaluation_results WHERE run_id = ?")
      .get(runId) as { seq: number };
    db.prepare(
      `INSERT INTO evaluation_results (
        run_id, seq, case_name, case_file, model, status, duration_ms, input_tokens, output_tokens,
        total_tokens, cost_usd, session_id, transcript_path, assertions_json, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      runId,
      next.seq,
      result.caseName,
      result.caseFile,
      result.model,
      result.status,
      result.durationMs,
      result.inputTokens,
      result.outputTokens,
      result.totalTokens,
      result.costUsd,
      result.sessionId,
      result.transcriptPath,
      JSON.stringify(result.assertions),
      result.error ?? null,
    );
    db.prepare(
      `UPDATE evaluation_runs SET total = total + 1, passed = passed + ? WHERE run_id = ?`,
    ).run(result.status === "passed" ? 1 : 0, runId);
  }

  finishRun(runId: string, update: { status: Exclude<EvaluationRunStatus, "running">; finishedAt: number; error?: string | null }): void {
    this.database()
      .prepare(
        `UPDATE evaluation_runs SET status = ?, finished_at = ?, error = ? WHERE run_id = ? AND status = 'running'`,
      )
      .run(update.status, update.finishedAt, update.error ?? null, runId);
  }

  /**
   * Runs left `running` by a Host process that is gone (crash, kill) can never finish. Several
   * windows' Hosts share this database, so only runs whose owning process no longer exists change.
   */
  markAbandonedRuns(
    finishedAt: number,
    isProcessAlive: (pid: number) => boolean,
  ): Array<{ runId: string; workspacePath: string }> {
    const db = this.database();
    const rows = db
      .prepare("SELECT run_id, host_pid, workspace_path FROM evaluation_runs WHERE status = 'running'")
      .all() as Array<{ run_id: string; host_pid: number | null; workspace_path: string }>;
    const abandoned: Array<{ runId: string; workspacePath: string }> = [];
    for (const row of rows) {
      if (row.host_pid !== null && isProcessAlive(row.host_pid)) continue;
      this.finishRun(row.run_id, {
        status: "error",
        finishedAt,
        error: "The run ended when Orvlet stopped.",
      });
      abandoned.push({ runId: row.run_id, workspacePath: row.workspace_path });
    }
    return abandoned;
  }

  /**
   * Inserts the run only when no other run of the project is running (one run per project, across
   * every window's Host sharing this database). `isRunLive` decides whether a `running` row still
   * has an owner. Returns false, inserting nothing, when the project is busy.
   */
  insertRunIfProjectIdle(
    run: Parameters<EvaluationResultsRepo["insertRun"]>[0],
    isRunLive: (row: { runId: string; hostPid: number | null }) => boolean,
  ): boolean {
    const db = this.database();
    db.exec("BEGIN IMMEDIATE");
    try {
      const rows = db
        .prepare(
          "SELECT run_id, host_pid FROM evaluation_runs WHERE workspace_key = ? AND status = 'running'",
        )
        .all(run.workspaceKey) as Array<{ run_id: string; host_pid: number | null }>;
      if (rows.some((row) => isRunLive({ runId: row.run_id, hostPid: row.host_pid }))) {
        db.exec("ROLLBACK");
        return false;
      }
      this.insertRun(run);
      db.exec("COMMIT");
      return true;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  listRuns(workspaceKey: string, limit = 50): EvaluationRunSummary[] {
    const rows = this.database()
      .prepare(
        `SELECT * FROM evaluation_runs WHERE workspace_key = ? ORDER BY started_at DESC, run_id DESC LIMIT ?`,
      )
      .all(workspaceKey, limit) as unknown as RunRow[];
    return rows.map(toSummary);
  }

  getRun(runId: string): EvaluationRunDetail | null {
    const db = this.database();
    const row = db.prepare("SELECT * FROM evaluation_runs WHERE run_id = ?").get(runId) as
      | RunRow
      | undefined;
    if (!row) return null;
    const results = db
      .prepare("SELECT * FROM evaluation_results WHERE run_id = ? ORDER BY seq")
      .all(runId) as unknown as ResultRow[];
    return { ...toSummary(row), results: results.map(toResult) };
  }
}
