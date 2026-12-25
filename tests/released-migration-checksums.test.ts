import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runSqliteSessionMigrations } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/migration-runner.ts";
import { SQLITE_MIGRATIONS } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/migrations.ts";
import { runTasksDatabaseMigrations } from "../packages/services/src/session/tasksDatabase/migrations.ts";

// Released migrations are immutable (specs/standalone-desktop.md, "Migrations are immutable once
// released"). Existing databases record each applied migration's checksum and refuse to start on a
// mismatch, so editing a released migration, even a comment or whitespace inside its SQL, strands
// every user who already applied it.
//
// Every checksum below was computed from the commit that released the migration (3d0d56b8 unless
// noted; `git show <commit>:<path>`), with the same algorithm each runner uses: sha256 of the
// trimmed SQL for the session store, sha256 of JSON.stringify(checksumInput) for the tasks database.
//
// To pin a migration once it is released: run this test, take the checksum the runner records for
// it (the ledger rows the tests read), and append `[id, checksum]` to the matching list with a
// comment naming the releasing commit. Never change or remove an entry.

const RELEASED_SESSION_MIGRATIONS: readonly (readonly [string, string])[] = [
  ["0001_base_session_store", "60e2d6a38ab36f31417c4f92c02690c96c7dcaaa0b6abe1741117d62a55c6462"],
  ["0002_local_setting", "22a6ada9325c9ad55a00a1f0ecf72332c63c1e89fc3d91fec8d155bb0058b465"],
  ["0003_backfill_permission_local_setting", "bd880375ba7b948c8bcda847e7eb52bc568d065bcba48190f6c3bfb14d11b7dc"],
  ["0004_session_target", "df670752991c78e38e2f25b0a003abc0e9689bc8d4894351358f2f83335a3ae1"],
  ["0005_session_target_accounting", "6138ed4562dfdd5b571d39d3b62266c55dd9eb8f2f41948e046441a0e4a954cc"],
  ["0006_input_history_attachments", "a2eab98649d738e15bdae27de7c5c114713f7777c55aa4111b19e03ee5ced54f"],
  ["0007_workflow_script_runtime", "0068fc4bcaffe4de4669442a62eee227726e0e8e81b61c7458213a20ac596009"],
  ["0008_workflow_definition_scope", "f7ee304e4005c291fb8883cfc180005263e6c6b2f94077487443f2c17a71d3eb"],
  ["0009_session_title_metadata", "3855cf957177ae6319ae91866cdff59e946ca07a10b36b5b59689818bd13fe00"],
  ["0010_usage_observability", "36918b0a98f465fe844097aa60c65ef73ea9c62cc266f02742bf3fc2cedf860b"],
  ["0011_session_target_summary_title", "2b7723479426a4e7a1ed9901ed817495c1bbf63e9547eb1c63cd9e24bf9305f8"],
  ["0012_session_trace_id", "9dcef90998dd00c8ed1b22a2170e180eb15471b93947e65ebe101d41e96bdb60"],
  ["0013_session_target_active_run_accounting", "7ab185540ebb7d26c5403ca52a50de6cf161c79cb93ccd47ff1b43b87415fe1c"],
  ["0014_message_part_sequence", "66b45c45e4d3a1a60829f193f38d865dcdbd3de2eb78aa79ba954fe7ef1aab08"],
  ["0015_message_part_sequence_backfill_and_guard", "da3046bf061ebb5ba253bb772f0fc9e4d1f2856dac4cdbc4cc0a65aae00e8511"],
  ["0016_session_input_ledger", "18d51ae3f5e1425dc1e5c809282129fdc7430cacb6b1ce517b412ddbc34be790"],
  ["0017_session_input_start_now_delivery", "8c2da5985ecdf342438a2df713c9e18114276a0e85ce6f2e4f79bdf1596b52f8"],
  ["0018_session_input_failed_status", "a4d1a7b7c5d4af426b695769ed0f3a031efac8aa7af1f6412a85292c42b5d15b"],
  ["0019_dwf_journal", "1c8da5568d2357f25c392be486fae80e1f3ad3ebc830dab1bee941634573e8ba"],
  // Also accepts its pre-translation checksum; see session-migration-checksum-compatibility.test.mjs.
  ["0020_provider_model_selection", "d0e577387a687585cc354bf530f56429ab8c7049abd5de87a5682e37bebd3460"],
  ["0021_official_glm_selection", "433a8da454682406e962b043f2e0f412e9801bf7e4641ff25760aa16625ebafe"],
  ["0022_backfilled_session_reasoning", "aee472fe499e9c25d2e71df0fbc68d92e462b30d1d02919ca35d540bf133c99a"],
  ["0023_retired_identifier_cleanup", "dde41ec8535b736f9cefd15c4cdbe41ec824c992b959e14461ee9b3902fb3390"],
  ["0024_model_usage_cost", "1a09b34105bc4d27b43504a8e2aac5ccfa4a5e656e593192721710379a24c0e6"],
  // Released in dac36d13 (encrypted storage, wave 7).
  ["0025_encrypted_storage_guards", "76c76a8a417bb70c3ccff88a45730b20719f91efe63bea762be91f1a2a85084c"],
  ["0026_encrypted_storage_guards_v2", "65c2b6edf81827516c59127b0614281b622058aee34ec41a4b33089c0c3a5027"],
];

const RELEASED_TASKS_MIGRATIONS: readonly (readonly [string, string])[] = [
  ["0001_adopt_task_schema", "3e8337b015d94b05dd31a6003f3acc649e821794cfa288bc0af3022698bd4d17"],
  ["0002_provider_selection", "7244ef7c351f8d02750ab1953fff09f493a71befbf1b6e2d4bab726b0c6b48fc"],
  ["0003_official_glm_selection", "8987adb50ae412a46c294141c1af89ccfc252f22d41351bdf4c7528f56edc8b4"],
  ["0004_retired_identifier_cleanup", "3eb547f3a45f348700b8961855075c261ab2a8ac256389ddc812c71b4c710d6b"],
  ["0005_automation_run_budget", "553eb907612c917f8bdd0abcbf7aaf371266c5b825e7676333481661ef5e98f7"],
  ["0006_task_search_fts", "6ddf558cadf29ef8b7c975640429252ca4aa6636958dff39958f10c4cafd2157"],
  ["0007_automation_event_trigger", "e0dfd87251155ac783b6afd25027968403d5c08fe6c58825898fbc78fa042ddf"],
  ["0008_task_annotations", "49490128b7ba4003216a97da0abef825547ae7b468d68acb476e454bb1ea6a1c"],
  // Released in 3c43e8e4.
  ["0009_automation_catch_up", "0d2386f4703c87fc27d851fc1f5a57be25a2e5a015f3888c8bef16d7c15e9775"],
  // Released in dac36d13 (encrypted storage, wave 7).
  ["0010_task_sealed_content", "ad6062481bb5a2d69807844f1f575fffe127c886d783fab8293ba40a77b9e8a0"],
  ["0011_task_sealed_content_v2", "8b731d0b502e816c380619518d7550793f6a4c7402dbbd51afe4df0b10a146d9"],
];

function changedMessage(id: string): string {
  return `Released migration ${id} changed. Never edit a released migration; add a new one.`;
}

function assertPinned(
  pinned: readonly (readonly [string, string])[],
  actual: ReadonlyMap<string, string>,
): void {
  for (const [id, checksum] of pinned) {
    assert.ok(actual.has(id), `Released migration ${id} is missing. Never remove or rename a released migration.`);
    assert.equal(actual.get(id), checksum, changedMessage(id));
  }
}

function ledger(database: DatabaseSync, table: string): Map<string, string> {
  const rows = database.prepare(`select id, checksum from ${table}`).all() as {
    id: string;
    checksum: string;
  }[];
  return new Map(rows.map((row) => [row.id, row.checksum]));
}

test("session store: released migration SQL matches its pinned checksum", () => {
  const actual = new Map(
    SQLITE_MIGRATIONS.map((migration) => [
      migration.id,
      createHash("sha256").update(migration.sql.trim()).digest("hex"),
    ]),
  );
  assertPinned(RELEASED_SESSION_MIGRATIONS, actual);
});

test("session store: the runner records the pinned checksum for every released migration", () => {
  const database = new DatabaseSync(":memory:");
  try {
    runSqliteSessionMigrations(database, ":memory:");
    assertPinned(RELEASED_SESSION_MIGRATIONS, ledger(database, "schema_migration"));
  } finally {
    database.close();
  }
});

test("tasks database: the runner records the pinned checksum for every released migration", () => {
  const database = new DatabaseSync(":memory:");
  try {
    runTasksDatabaseMigrations(database);
    assertPinned(RELEASED_TASKS_MIGRATIONS, ledger(database, "tasks_schema_migration"));
  } finally {
    database.close();
  }
});
