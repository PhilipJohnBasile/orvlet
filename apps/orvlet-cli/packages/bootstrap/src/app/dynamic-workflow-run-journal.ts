// ============================================================
// Dynamic Workflow Run Service: journal capability detection, store resolution and narrowing
// ============================================================
// split out of dynamic-workflow-run-service.ts to stay under the oxlint max-lines limit (400), taking the journal /
// the task link store structural narrowing and the four-group capability detection are split out into this file; the public side remains exported from dynamic-workflow-run-service.ts
// to export.
//
// Every lookup here follows the same discipline: store is a port and can be replaced, so it is detected by capability rather than instanceof;
// A missing implementation **falls through** (read not implemented / returns empty / not built), never quietly falling back to the in-memory implementation.

import type { DwfRunIntrospectionQueries, DwfRunSessionListItem } from "@orvlet/adapters/storage";
import type { CreateSessionTaskLinkInput, Logger, SessionStorePort } from "@orvlet/contracts";
import type { JournalStorePort, RunRecord } from "@orvlet/dynamic-workflow";

/** The task link in production is SqliteSessionStore; in tests it is a spy). */
export interface DynamicWorkflowTaskLinkStore {
  createSessionTaskLink(input: CreateSessionTaskLinkInput): Promise<unknown>;
}

/**
 * Structural narrowing of the task link store, handled the same way as {@link resolveDynamicWorkflowJournalStore}:
 * store is a port and can be replaced, so it is detected by capability
 * rather than instanceof. When the link is not built —
 * the actor session itself is still in the store, but only a few fields in the session tree (can be degraded without affecting run correctness).
 */
export function isDynamicWorkflowTaskLinkStore(
  store: SessionStorePort | undefined,
): store is SessionStorePort & DynamicWorkflowTaskLinkStore {
  return (
    typeof (store as { createSessionTaskLink?: unknown } | undefined)?.createSessionTaskLink ===
    "function"
  );
}

/**
 * Narrows a session store to a dwf journal. Structural check rather
 * than instanceof — store is a port,
 * and can be replaced (precedent: isScriptWorkflowStore, script-workflow-utils.ts).
 */
export function resolveDynamicWorkflowJournalStore(
  sessionStore: SessionStorePort | undefined,
  logger?: Logger,
): JournalStorePort | undefined {
  const candidate = sessionStore as
    | (SessionStorePort & { workflowJournalStore?: () => JournalStorePort })
    | undefined;
  if (typeof candidate?.workflowJournalStore !== "function") {
    // Graceful downgrade: ports are not wired → CreateWorkflow does not
    // fall back to the in-memory journal —
    // This makes the run appear to be running, but silently loses everything when the process exits.
    logger?.info?.("Dynamic workflow run service disabled: session store has no dwf journal", {
      event: "dynamic_workflow.run_service.unavailable",
      module: "bootstrap.app",
      reason: "session_store_missing_workflow_journal_store",
    });
    return undefined;
  }
  return candidate.workflowJournalStore();
}

/**
 * Host-side journal engine port + orphan-run narrow query.
 *
 * Intentionally **does not extend** the engine {@link JournalStorePort}: the engine only reads and writes its own row by runId, never queries by parent session
 * to find runs — these two queries are host needs; adding them to the
 * port would require every journal implementation to do things the engine
 * does not do
 * (the in-memory implementation does not provide them). As with {@link isDynamicWorkflowTaskLinkStore}, the same approach: capability detection
 * rather than instanceof; the store is a port and can be replaced.
 */
interface DynamicWorkflowJournalStore extends JournalStorePort {
  listNonTerminalRuns(parentSessionId: string): RunRecord[];
  /**
   * Lists runs for a parent session, ordered by most recent update, up to `limit` (service `listRunsForSession`).
   *
   * Returns {@link DwfRunSessionListItem} rather than `RunRecord`: `RunRecord` carries no timestamp (the engine does not
   * care about it), while the enumeration interface must report `updatedAt`. It does not read `result_json` (unbounded payload; the list does not display it),
   * but **retains failures** — the `resumable` flag depends on
   * `failure.code`.
   */
  listRunsByParentSession(parentSessionId: string, limit: number): DwfRunSessionListItem[];
}

/** The journal needs a small query to fetch orphaned (generated) SQLite rows; this is not the engine's concern. */
export function supportsNonTerminalRunQuery(
  journal: JournalStorePort,
): journal is JournalStorePort & Pick<DynamicWorkflowJournalStore, "listNonTerminalRuns"> {
  return (
    typeof (journal as Partial<DynamicWorkflowJournalStore>).listNonTerminalRuns === "function"
  );
}

/** journal Two queries independent detection: lack of one only down-level corresponding reading page, not even sitting. */
export function supportsRunEnumeration(
  journal: JournalStorePort,
): journal is JournalStorePort & Pick<DynamicWorkflowJournalStore, "listRunsByParentSession"> {
  return (
    typeof (journal as Partial<DynamicWorkflowJournalStore>).listRunsByParentSession === "function"
  );
}

/**
 * with run Interested in the province journal (`ListWorkflowRuns` / `GetWorkflowRun` The number of seats).
 *
 * signed**The only source**is adapters of {@link DwfRunIntrospectionQueries}(`import type`, when operating
 * Unintentionally not handcover here again: These four queries are not in the engine {@link JournalStorePort} The engine never
 * The summit run, they do not do polymer numbers), so they can only be
 * connected by ability to detect — once the signature moves, the compiler
 * will not say anything
 * It will only let two tools quietly down to “this session has no this ability.”
 */
export interface DynamicWorkflowIntrospectableJournal
  extends JournalStorePort, DwfRunIntrospectionQueries {}

/**
 * journal Do you bring run Internal survey.**4 Looking together**: The ability is complete (the list is required) listRuns, details need three additional entries),
 * The realization of a partial presence will only allow a tool to explode when it is running, rather than to see a visible downward.
 */
export function supportsRunIntrospection(
  journal: JournalStorePort,
): journal is DynamicWorkflowIntrospectableJournal {
  const candidate = journal as Partial<DwfRunIntrospectionQueries>;
  return (
    typeof candidate.countNodesByStatus === "function" &&
    typeof candidate.getRunRow === "function" &&
    typeof candidate.listRecentLogEvents === "function" &&
    typeof candidate.listRuns === "function"
  );
}
