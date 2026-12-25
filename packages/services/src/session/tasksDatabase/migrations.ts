import { databaseMigrationIdSchema, type DatabaseMigrationFacts } from "@orvlet/shared";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  AUTOMATION_SCHEMA,
  OFF_PEAK_SCHEMA,
  TASK_INDEX_SCHEMA,
} from "#src/session/tasksDatabase/schema-v1.js";
import { importLegacyAutomationSelections } from "#src/session/tasksDatabase/provider-selection-v2.js";
import { LEGACY_ACCOUNT_MODEL_ID_CASE_MIGRATION_SQL } from "#src/session/tasksDatabase/legacy-account-model-id-case-v3.js";
import { RETIRED_IDENTIFIER_CLEANUP_MIGRATION_SQL } from "#src/session/tasksDatabase/retired-identifier-cleanup-v4.js";
import { TASK_SEARCH_FTS_MIGRATION_SQL } from "#src/session/tasksDatabase/task-search-fts-v6.js";
import { TASK_ANNOTATIONS_MIGRATION_SQL } from "#src/session/tasksDatabase/task-annotations-v8.js";
import { TASK_SEALED_CONTENT_MIGRATION_SQL } from "#src/session/tasksDatabase/task-sealed-content-v10.js";
import { TASK_SEALED_CONTENT_V2_MIGRATION_SQL } from "#src/session/tasksDatabase/task-sealed-content-v11.js";
import { TASK_SEARCH_PRIVATE_SHELL_MIGRATION_SQL } from "#src/session/tasksDatabase/task-search-private-v13.js";
import { TASK_SESSION_VECTORS_MIGRATION_SQL } from "#src/session/tasksDatabase/task-session-vectors-v15.js";
import { TASK_CROSS_SESSION_MESSAGES_MIGRATION_SQL } from "#src/session/tasksDatabase/task-cross-session-messages-v16.js";
import { TASK_PROVIDER_ACCOUNTS_MIGRATION_SQL } from "#src/session/tasksDatabase/task-provider-accounts-v17.js";
import { TASK_GROUP_PARENTS_MIGRATION_SQL } from "#src/session/tasksDatabase/task-group-parents-v21.js";
import { TASK_SEARCH_CANCELLED_FTS_LATENCY_MIGRATION_SQL } from "#src/session/tasksDatabase/task-search-cancelled-fts-v29.js";

// Frozen: existing databases record this migration's checksum.
const AUTOMATION_RUN_BUDGET_MIGRATION_SQL = "ALTER TABLE automations ADD COLUMN run_budget TEXT";
// Frozen once released (specs/automation-triggers.md): event trigger config and its last observed state.
const AUTOMATION_EVENT_TRIGGER_MIGRATION_SQL =
  "ALTER TABLE automations ADD COLUMN event_trigger TEXT; ALTER TABLE automations ADD COLUMN event_state TEXT;";

// Frozen once released (specs/project-classification.md): a collection's one-line description.
const TASK_GROUP_DESCRIPTION_MIGRATION_SQL = "ALTER TABLE task_groups ADD COLUMN description TEXT";

// Frozen once released (specs/scheduled-tasks.md): missed-run policy and the pending "missed" marker.
const AUTOMATION_CATCH_UP_MIGRATION_SQL =
  "ALTER TABLE automations ADD COLUMN catch_up_policy TEXT; ALTER TABLE automations ADD COLUMN missed_run_at INTEGER;";

// Frozen once released (specs/dots.md): the main-agent profile of an automation's runs.
const AUTOMATION_AGENT_PROFILE_MIGRATION_SQL =
  "ALTER TABLE automations ADD COLUMN agent_profile TEXT";

// Frozen once released (specs/runner-scheduled-automations-row1361.md): a runner execution target,
// and the runner identity, runner task and cancel request of each run.
const AUTOMATION_RUNNER_TARGET_MIGRATION_SQL =
  "ALTER TABLE automations ADD COLUMN execution_target TEXT; ALTER TABLE automation_runs ADD COLUMN runner_identity TEXT; ALTER TABLE automation_runs ADD COLUMN runner_task_id TEXT; ALTER TABLE automation_runs ADD COLUMN cancel_requested_at INTEGER;";

// Frozen once released (specs/idle-time-tasks.md): idle-time task conditions and the wait reason.
const AUTOMATION_IDLE_CONDITIONS_MIGRATION_SQL =
  "ALTER TABLE automations ADD COLUMN idle_conditions TEXT; ALTER TABLE automations ADD COLUMN idle_wait_reason TEXT;";

// Frozen once released (specs/scheduled-tasks.md, "Recurrence rules", "Several projects", "Run history"):
// an RFC 5545 rule, more projects, a manual-only flag, why a run was skipped, read and archive marks,
// and one result row per project of a run.
const AUTOMATION_RRULE_PROJECTS_RUN_STATE_MIGRATION_SQL = [
  "ALTER TABLE automations ADD COLUMN rrule TEXT;",
  "ALTER TABLE automations ADD COLUMN extra_projects TEXT;",
  "ALTER TABLE automations ADD COLUMN manual_only INTEGER NOT NULL DEFAULT 0;",
  "ALTER TABLE automation_runs ADD COLUMN skip_kind TEXT;",
  "ALTER TABLE automation_runs ADD COLUMN read_at INTEGER;",
  "ALTER TABLE automation_runs ADD COLUMN archived_at INTEGER;",
  // The read/unread receipt revision of a task (ledger row 1840): bumped whenever unread_at changes.
  "ALTER TABLE tasks ADD COLUMN read_revision INTEGER NOT NULL DEFAULT 0;",
  `CREATE TABLE IF NOT EXISTS automation_run_projects (
    run_id TEXT NOT NULL,
    project_key TEXT NOT NULL,
    workspace_path TEXT NOT NULL,
    workspace_identity TEXT,
    session_id TEXT,
    outcome TEXT,
    error TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, project_key)
  );`,
].join("\n");

const AUTOMATION_CONTEXT_MIGRATION_SQL =
  "ALTER TABLE automations ADD COLUMN context_mode TEXT; ALTER TABLE automations ADD COLUMN context_revision TEXT; CREATE TRIGGER automation_context_move_fence AFTER UPDATE OF workspace_key, workspace_path, workspace_identity ON automations WHEN OLD.workspace_key != NEW.workspace_key OR OLD.workspace_path != NEW.workspace_path OR OLD.workspace_identity IS NOT NEW.workspace_identity BEGIN UPDATE automations SET context_revision = lower(hex(randomblob(16))) WHERE automation_id = NEW.automation_id; END;";

const AUTOMATION_CONTEXT_OPERATIONS_SQL = `
ALTER TABLE automations ADD COLUMN context_instance_id TEXT;
ALTER TABLE automations ADD COLUMN context_task_id TEXT;
ALTER TABLE automations ADD COLUMN context_task_token TEXT;
ALTER TABLE automations ADD COLUMN context_operation_id TEXT;
UPDATE automations SET context_instance_id=lower(hex(randomblob(16))), context_revision=COALESCE(context_revision,lower(hex(randomblob(16))));
CREATE TABLE automation_context_operations (
  operation_id TEXT PRIMARY KEY, automation_id TEXT NOT NULL, instance_id TEXT NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('reserved','admitting','accepted','rejected')),
  operation_json TEXT NOT NULL, updated_at INTEGER NOT NULL, scheduler_settled_at INTEGER
);
CREATE INDEX automation_context_operation_schedule ON automation_context_operations(automation_id,instance_id);
CREATE TRIGGER automation_context_provisional_move AFTER UPDATE OF workspace_key,workspace_path,workspace_identity ON automations
WHEN NEW.target_task_id IS NULL AND (OLD.workspace_key != NEW.workspace_key OR OLD.workspace_path != NEW.workspace_path OR OLD.workspace_identity IS NOT NEW.workspace_identity)
BEGIN UPDATE automations SET context_task_id=NULL,context_task_token=NULL WHERE automation_id=NEW.automation_id; END;
`;

const TASK_LAST_USER_MESSAGE_SQL = "ALTER TABLE tasks ADD COLUMN last_user_message_at INTEGER;";

const AUTOMATION_TARGET_MOVE_SQL =
  "ALTER TABLE automations ADD COLUMN previous_target_task_id TEXT; ALTER TABLE automations ADD COLUMN target_task_moved_at INTEGER;";

const AUTOMATION_OUTPUT_SCHEMA_SQL = "ALTER TABLE automations ADD COLUMN output_schema TEXT;";

const AUTOMATION_BASE_BRANCH_SQL = "ALTER TABLE automations ADD COLUMN base_branch TEXT;";

const AUTOMATION_MANUAL_CLAIM_OWNER_SQL = `
ALTER TABLE automations ADD COLUMN manual_claim_run_id TEXT;
UPDATE automations SET manual_claim_run_id=(
  SELECT MIN(r.run_id) FROM automation_runs r
  WHERE r.automation_id=automations.automation_id AND r.workspace_key=automations.workspace_key
    AND r.dispatch_status IN ('claimed','dispatched')
    AND (r.outcome IS NULL OR r.outcome='running')
  HAVING COUNT(*)=1 AND MIN(r.trigger)<>'schedule'
) WHERE running=1;
`;

// Frozen historical column statements. Never derive them from the live repository schema, or a new build would change the applied checksum.
const columns = [
  ["tasks", "title_overridden", "INTEGER NOT NULL DEFAULT 0"],
  ["tasks", "last_unread_at", "INTEGER NOT NULL DEFAULT 0"],
  ["tasks", "searchable_text", "TEXT NOT NULL DEFAULT ''"],
  ["tasks", "cron_automation_id", "TEXT"],
  ["tasks", "off_peak_task_id", "TEXT"],
  ["automations", "target_task_id", "TEXT"],
  ["automations", "bot_delivery_target", "TEXT"],
  ["automations", "mode", "TEXT"],
  ["automations", "end_at", "INTEGER"],
  ["automations", "schedule_rule", "TEXT"],
  ["automations", "schedule_edited_by_user", "INTEGER NOT NULL DEFAULT 0"],
  ["automations", "thought_level", "TEXT"],
  ["automations", "model_selection", "TEXT"],
  ["automations", "scheduled_run_count", "INTEGER NOT NULL DEFAULT 0"],
  ["automation_runs", "model_selection", "TEXT"],
  ["off_peak_tasks", "thought_level", "TEXT"],
  ["off_peak_tasks", "model_selection", "TEXT"],
  ["off_peak_tasks", "history_deleted_at", "INTEGER"],
] as const;
const indexes = `
  CREATE INDEX IF NOT EXISTS idx_tasks_cron_automation ON tasks(cron_automation_id, updated_at DESC)
    WHERE cron_automation_id IS NOT NULL AND deleted=0;
  CREATE INDEX IF NOT EXISTS idx_tasks_off_peak_task ON tasks(off_peak_task_id, updated_at DESC)
    WHERE off_peak_task_id IS NOT NULL AND deleted=0;
  CREATE INDEX IF NOT EXISTS idx_automations_target_task ON automations(target_task_id) WHERE target_task_id IS NOT NULL;
`;
const terminalStatuses = "'completed','failed','cancelled'";
const activePredicate = `session_id IS NOT NULL AND status NOT IN (${terminalStatuses})`;
const boundIndex = `CREATE UNIQUE INDEX IF NOT EXISTS idx_off_peak_bound_active ON off_peak_tasks(workspace_key,session_id) WHERE ${activePredicate}`;

// and Agent It is also a series of business, but not cross-space depending on its specifics adapter. TS Conversion using a freezing version,
// disable function.toString by hash: Electron/SEA Packaging will change the function text rather than migrating the vocabulary.
const definitions = [
  {
    id: "0001_adopt_task_schema",
    checksumInput: [
      TASK_INDEX_SCHEMA,
      AUTOMATION_SCHEMA,
      OFF_PEAK_SCHEMA,
      columns,
      indexes,
      boundIndex,
      "scheduled-count-backfill-v1",
    ],
  },
  {
    id: "0002_provider_selection",
    checksumInput: ["legacy-automation-selection-v1", "no-provider-for-legacy-off-peak-v1"],
  },
  {
    // The migration id is frozen for existing databases.
    id: "0003_official_glm_selection",
    checksumInput: [LEGACY_ACCOUNT_MODEL_ID_CASE_MIGRATION_SQL],
  },
  {
    id: "0004_retired_identifier_cleanup",
    checksumInput: [RETIRED_IDENTIFIER_CLEANUP_MIGRATION_SQL],
  },
  {
    // specs/model-cost-and-budgets.md "Automation budget": JSON budget, null means unlimited.
    id: "0005_automation_run_budget",
    checksumInput: [AUTOMATION_RUN_BUDGET_MIGRATION_SQL],
  },
  {
    // specs/session-search.md: full-text index over title and searchable_text.
    id: "0006_task_search_fts",
    checksumInput: [TASK_SEARCH_FTS_MIGRATION_SQL],
  },
  {
    // specs/automation-triggers.md: nullable JSON columns; absent means schedule/manual only.
    id: "0007_automation_event_trigger",
    checksumInput: [AUTOMATION_EVENT_TRIGGER_MIGRATION_SQL],
  },
  {
    // specs/session-chapters.md and specs/suggested-tasks.md: per-task pins and suggestions.
    id: "0008_task_annotations",
    checksumInput: [TASK_ANNOTATIONS_MIGRATION_SQL],
  },
  {
    // specs/scheduled-tasks.md: nullable; absent policy means run-once.
    id: "0009_automation_catch_up",
    checksumInput: [AUTOMATION_CATCH_UP_MIGRATION_SQL],
  },
  {
    // specs/encrypted-storage.md: encrypted search text, the storage guard and its triggers.
    id: "0010_task_sealed_content",
    checksumInput: [TASK_SEALED_CONTENT_MIGRATION_SQL],
  },
  {
    // specs/encrypted-storage.md "Formats": the triggers accept format 2 envelopes (`orvenc2:`) only.
    id: "0011_task_sealed_content_v2",
    checksumInput: [TASK_SEALED_CONTENT_V2_MIGRATION_SQL],
  },
  {
    // specs/project-classification.md: nullable; absent means no description.
    id: "0012_task_group_description",
    checksumInput: [TASK_GROUP_DESCRIPTION_MIGRATION_SQL],
  },
  {
    // specs/composer-context-references.md: search text indexed with private `!!` rows is cleared.
    id: "0013_task_search_without_private_shell",
    checksumInput: [TASK_SEARCH_PRIVATE_SHELL_MIGRATION_SQL],
  },
  {
    // specs/dots.md: nullable; absent means runs start without a profile.
    id: "0014_automation_agent_profile",
    checksumInput: [AUTOMATION_AGENT_PROFILE_MIGRATION_SQL],
  },
  {
    // specs/session-search-vector-rag.md: local SearchSessions vectors and cache invalidation.
    id: "0015_task_session_vectors",
    checksumInput: [TASK_SESSION_VECTORS_MIGRATION_SQL],
  },
  {
    // specs/cross-session-messaging-v153-row-1378.md: scoped recipient policy and durable held messages.
    id: "0016_task_cross_session_messages",
    checksumInput: [TASK_CROSS_SESSION_MESSAGES_MIGRATION_SQL],
  },
  {
    // specs/provider-account-switcher.md "Per-task account": one account id per task and provider.
    id: "0017_task_provider_accounts",
    checksumInput: [TASK_PROVIDER_ACCOUNTS_MIGRATION_SQL],
  },
  {
    // specs/runner-scheduled-automations-row1361.md: runs on a user-owned runner.
    id: "0018_automation_runner_target",
    checksumInput: [AUTOMATION_RUNNER_TARGET_MIGRATION_SQL],
  },
  {
    // specs/idle-time-tasks.md: an idle-time task's conditions and its current wait reason.
    id: "0019_automation_idle_conditions",
    checksumInput: [AUTOMATION_IDLE_CONDITIONS_MIGRATION_SQL],
  },
  {
    // specs/scheduled-tasks.md: recurrence rule, more projects, manual-only, skip reasons, read/archive marks.
    id: "0020_automation_rrule_projects_run_state",
    checksumInput: [AUTOMATION_RRULE_PROJECTS_RUN_STATE_MIGRATION_SQL],
  },
  {
    // specs/nested-collections.md: a collection inside another collection, one level.
    id: "0021_task_group_parents",
    checksumInput: [TASK_GROUP_PARENTS_MIGRATION_SQL],
  },
  { id: "0022_automation_context", checksumInput: [AUTOMATION_CONTEXT_MIGRATION_SQL] },
  { id: "0023_automation_context_operations", checksumInput: [AUTOMATION_CONTEXT_OPERATIONS_SQL] },
  { id: "0024_automation_manual_claim_owner", checksumInput: [AUTOMATION_MANUAL_CLAIM_OWNER_SQL] },
  { id: "0025_automation_base_branch", checksumInput: [AUTOMATION_BASE_BRANCH_SQL] },
  { id: "0026_task_last_user_message", checksumInput: [TASK_LAST_USER_MESSAGE_SQL] },
  { id: "0027_automation_target_move", checksumInput: [AUTOMATION_TARGET_MOVE_SQL] },
  { id: "0028_automation_output_schema", checksumInput: [AUTOMATION_OUTPUT_SCHEMA_SQL] },
  {
    id: "0029_task_search_cancelled_fts_latency",
    checksumInput: [TASK_SEARCH_CANCELLED_FTS_LATENCY_MIGRATION_SQL],
  },
] as const;

export function runTasksDatabaseMigrations(
  db: DatabaseSync,
  options: {
    transactionOpen?: boolean;
    migration?: DatabaseMigrationFacts;
    onProgress?: (phase: "migrating" | "committing", migration: DatabaseMigrationFacts) => void;
  } = {},
): void {
  if (!options.transactionOpen) db.exec("BEGIN IMMEDIATE");
  const migrationFacts: DatabaseMigrationFacts = options.migration ?? {
    kind: "none",
    executedCount: 0,
    committedCount: 0,
  };
  let currentMigrationId: string | undefined;
  try {
    if (!options.migration) migrationFacts.kind = inspectTasksMigrationKind(db);
    db.exec(`CREATE TABLE IF NOT EXISTS tasks_schema_migration (
      id TEXT PRIMARY KEY, checksum TEXT NOT NULL, time_applied INTEGER NOT NULL
    )`);
    // The Lock, Version SQL Recommended before; the vacant account is none, Unusual numbers are not sent as the original remote test.
    const baseline = db
      .prepare("SELECT id FROM tasks_schema_migration ORDER BY id DESC LIMIT 1")
      .get();
    migrationFacts.lastAppliedMigrationId = baseline
      ? databaseMigrationIdSchema.safeParse(baseline.id).data
      : null;
    for (const migration of definitions) {
      currentMigrationId = migration.id;
      const checksum = createHash("sha256")
        .update(JSON.stringify(migration.checksumInput))
        .digest("hex");
      const applied = db
        .prepare("SELECT checksum FROM tasks_schema_migration WHERE id=?")
        .get(migration.id);
      if (applied) {
        if (applied.checksum !== checksum)
          throw Object.assign(
            new Error(`Task database migration checksum mismatch: ${migration.id}`),
            { kind: "checksum_mismatch" },
          );
        continue;
      }
      if (migrationFacts.kind === "none") migrationFacts.kind = "upgrade";
      options.onProgress?.("migrating", { ...migrationFacts });
      if (migration.id === "0001_adopt_task_schema") adoptSchema(db);
      else if (migration.id === "0002_provider_selection") importLegacyAutomationSelections(db);
      else if (migration.id === "0003_official_glm_selection")
        db.exec(LEGACY_ACCOUNT_MODEL_ID_CASE_MIGRATION_SQL);
      else if (migration.id === "0004_retired_identifier_cleanup")
        db.exec(RETIRED_IDENTIFIER_CLEANUP_MIGRATION_SQL);
      else if (migration.id === "0005_automation_run_budget")
        db.exec(AUTOMATION_RUN_BUDGET_MIGRATION_SQL);
      else if (migration.id === "0006_task_search_fts") db.exec(TASK_SEARCH_FTS_MIGRATION_SQL);
      else if (migration.id === "0007_automation_event_trigger")
        db.exec(AUTOMATION_EVENT_TRIGGER_MIGRATION_SQL);
      else if (migration.id === "0008_task_annotations") db.exec(TASK_ANNOTATIONS_MIGRATION_SQL);
      else if (migration.id === "0009_automation_catch_up")
        db.exec(AUTOMATION_CATCH_UP_MIGRATION_SQL);
      else if (migration.id === "0010_task_sealed_content")
        db.exec(TASK_SEALED_CONTENT_MIGRATION_SQL);
      else if (migration.id === "0011_task_sealed_content_v2")
        db.exec(TASK_SEALED_CONTENT_V2_MIGRATION_SQL);
      else if (migration.id === "0012_task_group_description")
        db.exec(TASK_GROUP_DESCRIPTION_MIGRATION_SQL);
      else if (migration.id === "0013_task_search_without_private_shell")
        db.exec(TASK_SEARCH_PRIVATE_SHELL_MIGRATION_SQL);
      else if (migration.id === "0014_automation_agent_profile")
        db.exec(AUTOMATION_AGENT_PROFILE_MIGRATION_SQL);
      else if (migration.id === "0015_task_session_vectors")
        db.exec(TASK_SESSION_VECTORS_MIGRATION_SQL);
      else if (migration.id === "0016_task_cross_session_messages")
        db.exec(TASK_CROSS_SESSION_MESSAGES_MIGRATION_SQL);
      else if (migration.id === "0017_task_provider_accounts")
        db.exec(TASK_PROVIDER_ACCOUNTS_MIGRATION_SQL);
      else if (migration.id === "0018_automation_runner_target")
        db.exec(AUTOMATION_RUNNER_TARGET_MIGRATION_SQL);
      else if (migration.id === "0019_automation_idle_conditions")
        db.exec(AUTOMATION_IDLE_CONDITIONS_MIGRATION_SQL);
      else if (migration.id === "0020_automation_rrule_projects_run_state")
        db.exec(AUTOMATION_RRULE_PROJECTS_RUN_STATE_MIGRATION_SQL);
      else if (migration.id === "0021_task_group_parents") db.exec(TASK_GROUP_PARENTS_MIGRATION_SQL);
      else if (migration.id === "0022_automation_context") db.exec(AUTOMATION_CONTEXT_MIGRATION_SQL);
      else if (migration.id === "0023_automation_context_operations") db.exec(AUTOMATION_CONTEXT_OPERATIONS_SQL);
      else if (migration.id === "0024_automation_manual_claim_owner") db.exec(AUTOMATION_MANUAL_CLAIM_OWNER_SQL);
      else if (migration.id === "0025_automation_base_branch") db.exec(AUTOMATION_BASE_BRANCH_SQL);
      else if (migration.id === "0026_task_last_user_message") db.exec(TASK_LAST_USER_MESSAGE_SQL);
      else if (migration.id === "0027_automation_target_move") db.exec(AUTOMATION_TARGET_MOVE_SQL);
      else if (migration.id === "0028_automation_output_schema") db.exec(AUTOMATION_OUTPUT_SCHEMA_SQL);
      else db.exec(TASK_SEARCH_CANCELLED_FTS_LATENCY_MIGRATION_SQL);
      migrationFacts.executedCount++;
      db.prepare("INSERT INTO tasks_schema_migration VALUES(?,?,?)").run(
        migration.id,
        checksum,
        Date.now(),
      );
    }
    options.onProgress?.("committing", { ...migrationFacts });
    db.exec("COMMIT");
    migrationFacts.committedCount = migrationFacts.executedCount;
  } catch (error) {
    // It’s probably because of the rollback IO Failure cannot cover the abnormalities that really lead to migration failure.
    try {
      if (db.isTransaction) db.exec("ROLLBACK");
    } catch {
      /* The calling party shut down the connection to restore. */
    }
    if (error && typeof error === "object" && currentMigrationId)
      Object.assign(error, { migrationId: currentMigrationId });
    throw error;
  }
}

function adoptSchema(db: DatabaseSync): void {
  db.exec(TASK_INDEX_SCHEMA + AUTOMATION_SCHEMA + OFF_PEAK_SCHEMA);
  for (const [table, column, definition] of columns) {
    const existing = db.prepare(`PRAGMA table_info(${table})`).all();
    if (existing.some((entry) => entry.name === column)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    if (table === "automations" && column === "scheduled_run_count") {
      db.exec("UPDATE automations SET scheduled_run_count=run_count");
    }
  }
  db.exec(indexes);
  // Follow the old repeated linking reservation strategy, but no longer sweat the authority/The language/The disks are real SQL The mistake.
  const duplicate = db
    .prepare(`SELECT 1 FROM off_peak_tasks WHERE ${activePredicate}
    GROUP BY workspace_key, session_id HAVING count(*)>1 LIMIT 1`)
    .get();
  if (!duplicate) db.exec(boundIndex);
}

/** Delivery is only re-setting and initialization is completed; each new connection remains confirmed by the frozen account, replaced/The empty documents cannot be false ready. */
export function areTasksDatabaseMigrationsApplied(db: DatabaseSync): boolean {
  if (
    !db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks_schema_migration'")
      .get()
  )
    return false;
  for (const migration of definitions) {
    const row = db
      .prepare("SELECT checksum FROM tasks_schema_migration WHERE id=?")
      .get(migration.id);
    if (!row) return false;
    const expected = createHash("sha256")
      .update(JSON.stringify(migration.checksumInput))
      .digest("hex");
    if (row.checksum !== expected)
      throw Object.assign(new Error(`Task database migration checksum mismatch: ${migration.id}`), {
        kind: "checksum_mismatch",
      });
  }
  return true;
}

/** Read only the book of the exhibition pre-examination, not authorized to execute; migration runner Every one is checked after the lock. */
export function inspectTasksMigrationKind(db: DatabaseSync): DatabaseMigrationFacts["kind"] {
  const hasLedger = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks_schema_migration'")
    .get();
  let pending = false;
  for (const migration of definitions) {
    const row = hasLedger
      ? db.prepare("SELECT checksum FROM tasks_schema_migration WHERE id=?").get(migration.id)
      : undefined;
    if (!row) pending = true;
    else if (
      row.checksum !==
      createHash("sha256").update(JSON.stringify(migration.checksumInput)).digest("hex")
    )
      throw Object.assign(new Error(`Task database migration checksum mismatch: ${migration.id}`), {
        kind: "checksum_mismatch",
        migrationId: migration.id,
      });
  }
  if (!pending) return "none";
  return db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT IN ('tasks_schema_migration', 'sqlite_sequence') LIMIT 1",
    )
    .get()
    ? "upgrade"
    : "initialize";
}
