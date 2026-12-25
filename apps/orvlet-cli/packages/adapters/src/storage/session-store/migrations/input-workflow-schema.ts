import type { SqliteMigration } from "../migration-types.js";
import { PROVIDER_MODEL_SELECTION_MIGRATION_SQL } from "./0020-provider-model-selection.js";

export const INPUT_WORKFLOW_SCHEMA_MIGRATIONS: readonly SqliteMigration[] = [
  {
    appVersion: "0.15.2",
    id: "0016_session_input_ledger",
    // session_input table: the durable lifecycle of input
    // admitted -> promoted / cancelled / discarded. The batch exists only when awakened;
    // Process memory (event logs are also memory); a crash is silent loss; the booklet leaves "queue disappears but not entered"
    // history": it cannot quietly wait for the durable that the incoming class command provides.
    sql: `
      create table if not exists session_input (
        id text primary key,
        session_id text not null references session(id) on delete cascade,
        kind text not null,
        delivery text not null check(delivery in ('guide', 'queue')),
        payload text not null,
        admitted_sequence integer not null,
        promoted_sequence integer,
        promoted_message_id text,
        status text not null check(status in ('admitted', 'promoted', 'cancelled', 'discarded')),
        status_reason text,
        time_created integer not null,
        time_updated integer not null
      );

      create index if not exists session_input_session_admitted_idx
        on session_input(session_id, admitted_sequence);
      create index if not exists session_input_session_status_idx
        on session_input(session_id, status);
    `,
  },
  {
    appVersion: "0.15.2",
    id: "0017_session_input_start_now_delivery",
    // all input commands are durably admitted at execution time; startNow also needs to be independent
    // delivery, and cannot be hidden behind a queue. SQLite cannot modify CHECK, so the table must be rebuilt with the data preserved.
    sql: `
      alter table session_input rename to session_input_before_start_now;

      create table session_input (
        id text primary key,
        session_id text not null references session(id) on delete cascade,
        kind text not null,
        delivery text not null check(delivery in ('startNow', 'guide', 'queue')),
        payload text not null,
        admitted_sequence integer not null,
        promoted_sequence integer,
        promoted_message_id text,
        status text not null check(status in ('admitted', 'promoted', 'cancelled', 'discarded')),
        status_reason text,
        time_created integer not null,
        time_updated integer not null
      );

      insert into session_input (
        id, session_id, kind, delivery, payload, admitted_sequence,
        promoted_sequence, promoted_message_id, status, status_reason,
        time_created, time_updated
      )
      select
        id, session_id, kind, delivery, payload, admitted_sequence,
        promoted_sequence, promoted_message_id, status, status_reason,
        time_created, time_updated
      from session_input_before_start_now;

      drop table session_input_before_start_now;

      create index session_input_session_admitted_idx
        on session_input(session_id, admitted_sequence);
      create index session_input_session_status_idx
        on session_input(session_id, status);
    `,
  },
  {
    appVersion: "0.15.2",
    id: "0018_session_input_failed_status",
    // fork bundle: after submission the child runtime may still fail to start synchronously; the input already belongs to the parent
    // accepted fact Accepted, cannot be concealed cancelled/discarded; Added durable failed Finally and passed
    // rebuilt CHECK It is guaranteed that the old library can also be written after upgrading, and reboot will not consume it again or rewrite it.
    sql: `
      alter table session_input rename to session_input_before_failed_status;

      create table session_input (
        id text primary key,
        session_id text not null references session(id) on delete cascade,
        kind text not null,
        delivery text not null check(delivery in ('startNow', 'guide', 'queue')),
        payload text not null,
        admitted_sequence integer not null,
        promoted_sequence integer,
        promoted_message_id text,
        status text not null check(status in ('admitted', 'promoted', 'cancelled', 'discarded', 'failed')),
        status_reason text,
        time_created integer not null,
        time_updated integer not null
      );

      insert into session_input (
        id, session_id, kind, delivery, payload, admitted_sequence,
        promoted_sequence, promoted_message_id, status, status_reason,
        time_created, time_updated
      )
      select
        id, session_id, kind, delivery, payload, admitted_sequence,
        promoted_sequence, promoted_message_id, status, status_reason,
        time_created, time_updated
      from session_input_before_failed_status;

      drop table session_input_before_failed_status;

      create index session_input_session_admitted_idx
        on session_input(session_id, admitted_sequence);
      create index session_input_session_status_idx
        on session_input(session_id, status);
    `,
  },
  {
    appVersion: "0.16.5",
    id: "0019_dwf_journal",
    // dynamic-workflow Execute the engine durable journal.
    // legacy of workflow_* The table is just a template not home: dwf_* One of them, with the existing workflow The mechanism is independent of each other.
    //
    // This article is beta The development period 0019–0030 12 Migration**The single baseline**: Four tables in one form
    // 0030 After the end. middle (three times for relief) CHECK The entire rebuilding, 0028 The name is only existing
    // In the internal preview box, the way to gather is to remove four pieces dwf_* Table and clean schema_migration in dwf The accounting,
    // The next start is rebuilt by this article. beta After this article
    // Not to change: runner by checksum The history of migration can only be added.
    //
    // Only for occupation 0019 This place, let me
    // staging The subsequent migration from 0020 Number start, functional branches return ledger Not to hit the number. four tables are unharmed before function landing.
    //
    // A few intentional designs:
    // 1) parent_session_id / session_id is pure text, not added FOREIGN KEY — sub-agent session running into memory
    //    event store above, no session and the runner opened pragma foreign_keys = on, Really Added FK
    //    It will be legal journal The record is outside the door. dwf_* No other tables are quoted or quoted.
    // 2) dwf_run No boundary limit / token The budget line: run grade
    //    token It is only observed, that is spent_tokens.
    // 3) dwf_node of unique(run_id, actor_id, actor_seq) Cannot implement: putNode It is access→The settlement→Statistics
    //    Filled back upsert, actor The coordinates are divided into three empty rows; each sub-agent actor_seq Unicity is kept by the engine.
    //    report / artifact There is no line no nodes: once in writing, status and constantly completed, actor Three full spaces.
    // 4) All can be empty.” NULL The absence: result_json / name / tool_call_id / args_json /
    //    resumed_from / resolved_model / message_boundary / artifact_id / input_json All is decoded
    //    The missing key ( args_json dissolved `{}`), No value.
    // 5) The index is the form of the query (in order opposite, the full table can only be scratched):
    //    - dwf_run_cwd_idx: by cwd Take history run, "cwd The value + time_updated Repeated + limit".
    //    - dwf_node_artifact_idx: this run The product and the id Take the label report and yeah.
    //    - dwf_event_artifact_idx: Number of signs journal sequence The source, the source, is dwf_event rather than
    //      dwf_node; The expression index ( SQLite ≥ 3.9)so it need not scan the entire journal. Third line sequence not
    //      Decorated — without it the planner would rather go unique(run_id, sequence) the automatic index is successively scaning the product.
    sql: `
      create table if not exists dwf_run (
        id text primary key,
        parent_session_id text,
        cwd text,
        name text,
        script_text text,
        script_hash text,
        args_json text,
        tool_call_id text,
        resumed_from text,
        caps_max_concurrency integer not null,
        spent_tokens integer not null default 0,
        status text not null check(status in (
          'pending',
          'running',
          'completed',
          'failed',
          'cancelled'
        )),
        result_json text,
        failure_json text,
        time_created integer not null,
        time_updated integer not null
      );

      create index if not exists dwf_run_cwd_idx on dwf_run(cwd, time_updated);

      create table if not exists dwf_actor (
        id integer primary key autoincrement,
        run_id text not null references dwf_run(id) on delete cascade,
        site_id text not null,
        ordinal integer not null,
        name text,
        persona_json text,
        resolved_model text,
        session_id text,
        time_created integer not null,
        time_updated integer not null,
        unique(run_id, site_id, ordinal)
      );

      create index if not exists dwf_actor_run_idx on dwf_actor(run_id);

      create table if not exists dwf_node (
        id integer primary key autoincrement,
        run_id text not null references dwf_run(id) on delete cascade,
        site_id text not null,
        ordinal integer not null,
        kind text not null check(kind in ('ask', 'world-read', 'world-run', 'report', 'artifact')),
        actor_site_id text,
        actor_ordinal integer,
        actor_seq integer,
        input_hash text not null,
        input_json text,
        status text not null check(status in ('running', 'completed', 'failed')),
        result_json text,
        error_json text,
        stats_json text,
        message_boundary integer,
        artifact_id text,
        time_created integer not null,
        time_updated integer not null,
        unique(run_id, site_id, ordinal)
      );

      create index if not exists dwf_node_run_idx on dwf_node(run_id);
      create index if not exists dwf_node_artifact_idx on dwf_node(run_id, artifact_id);

      create table if not exists dwf_event (
        id integer primary key autoincrement,
        run_id text not null references dwf_run(id) on delete cascade,
        sequence integer not null,
        type text not null,
        payload_json text not null,
        time_created integer not null,
        unique(run_id, sequence)
      );

      create index if not exists dwf_event_artifact_idx
        on dwf_event(run_id, json_extract(payload_json, '$.artifactId'), sequence);
    `,
  },
  {
    appVersion: "0.16.5",
    id: "0020_provider_model_selection",
    sql: PROVIDER_MODEL_SELECTION_MIGRATION_SQL,
    // This source revision changed only two SQL comments from upstream 872ad960; keep its proven checksum readable.
    knownHistoricalChecksums: [
      "681180b4fcb497e13289b6970021678f24c975efdf3538777541105c5b2b444e",
    ],
  },

];
