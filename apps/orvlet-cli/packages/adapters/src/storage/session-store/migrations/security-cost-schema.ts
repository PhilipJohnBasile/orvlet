import { LEGACY_PROVIDER_SELECTION_V21_SQL } from "./0021-legacy-provider-model-casing.js";
import { BACKFILLED_SESSION_REASONING_MIGRATION_SQL } from "./0022-backfilled-session-reasoning.js";
import { RETIRED_IDENTIFIER_CLEANUP_MIGRATION_SQL } from "./0023-retired-identifier-cleanup.js";
import { ENCRYPTED_STORAGE_GUARDS_MIGRATION_SQL } from "./0025-encrypted-storage-guards.js";
import { ENCRYPTED_STORAGE_GUARDS_V2_MIGRATION_SQL } from "./0026-encrypted-storage-guards-v2.js";
import type { SqliteMigration } from "../migration-types.js";

export const SECURITY_COST_SCHEMA_MIGRATIONS: readonly SqliteMigration[] = [
  {
    appVersion: "0.16.5",
    // Frozen id: existing databases record it in schema_migration.
    id: "0021_official_glm_selection",
    sql: LEGACY_PROVIDER_SELECTION_V21_SQL,
  },
  {
    appVersion: "0.16.5",
    id: "0022_backfilled_session_reasoning",
    sql: BACKFILLED_SESSION_REASONING_MIGRATION_SQL,
  },
  {
    appVersion: "0.16.5",
    id: "0023_retired_identifier_cleanup",
    sql: RETIRED_IDENTIFIER_CLEANUP_MIGRATION_SQL,
  },
  {
    appVersion: "0.16.9",
    // specs/model-cost-and-budgets.md: priced cost per request and a goal cost budget.
    // Existing rows keep null, which means "no price" and "no cost budget".
    id: "0024_model_usage_cost",
    sql: `
      alter table model_usage add column cost_usd real;
      alter table session_target add column cost_budget_usd real;
    `,
  },
  {
    appVersion: "0.16.9",
    // specs/encrypted-storage.md: triggers that refuse plaintext content while the store is encrypted.
    id: "0025_encrypted_storage_guards",
    sql: ENCRYPTED_STORAGE_GUARDS_MIGRATION_SQL,
  },
  {
    appVersion: "0.16.9",
    // specs/encrypted-storage.md "Formats": the guards accept format 2 envelopes (`orvenc2:`) only.
    id: "0026_encrypted_storage_guards_v2",
    sql: ENCRYPTED_STORAGE_GUARDS_V2_MIGRATION_SQL,
  },
  {
    appVersion: "0.16.9",
    // specs/audit-log.md: hash-chained, optionally signed record of tool approvals and executions.
    // No foreign key: deleting a task does not rewrite the chain.
    id: "0027_audit_log",
    sql: `
      create table if not exists audit_log (
        seq integer primary key,
        time integer not null,
        session_id text not null,
        workspace_path text,
        workspace_identity text,
        remote_session_id text,
        kind text not null,
        tool_name text not null,
        tool_call_id text not null,
        outcome text not null,
        input_digest text,
        prev_hash text not null,
        hash text not null,
        key_id text,
        signature text
      );
      create index if not exists audit_log_session_idx on audit_log(session_id);
      create index if not exists audit_log_time_idx on audit_log(time);
    `,
  },
  {
    appVersion: "0.16.9",
    // specs/worktrees.md "Dynamic workflow actors": an isolated actor's worktree, kept across resumes.
    id: "0028_dwf_actor_worktree",
    sql: `
      alter table dwf_actor add column worktree_json text;
    `,
  },
  {
    appVersion: "0.16.9",
    id: "0029_cli_task_deletion_admission",
    sql: `
      create table task_connection_owner (
        session_id text not null, owner_token text not null, owner_pid integer not null,
        primary key (session_id, owner_token)
      );
      create table deleted_task_id (id text primary key not null);
      create table task_guard_generation (generation integer not null);
      insert into task_guard_generation(generation) values (0);
    `,
  },
  {
    appVersion: "0.16.9",
    // Additive nullable facts; earlier rows and application rollback keep their data unchanged.
    id: "0030_prompt_cache_miss_attribution",
    sql: `
      alter table model_usage add column cache_miss_cause text
        check (cache_miss_cause in ('model_changed', 'system_or_tools_changed', 'likely_expired', 'other'));
      alter table model_usage add column cache_miss_request_id text;
    `,
  },
  {
    appVersion: "0.16.9",
    // specs/model-cost-and-budgets.md "Usage attribution": skill, plugin, MCP server, loop and
    // always-on context facts. Additive; earlier rows are unchanged.
    id: "0031_usage_attribution",
    sql: `
      create table if not exists usage_attribution (
        id text primary key,
        session_id text not null references session(id) on delete cascade,
        turn_id text,
        kind text not null check(kind in ('skill', 'plugin', 'mcp', 'loop', 'always_on')),
        name text not null,
        started_at integer not null,
        output_bytes integer not null default 0,
        estimated_tokens integer not null default 0
      );
      create index if not exists usage_attribution_started_kind_idx
        on usage_attribution(started_at, kind, name);
      create index if not exists usage_attribution_session_turn_idx
        on usage_attribution(session_id, turn_id);
    `,
  },
];
