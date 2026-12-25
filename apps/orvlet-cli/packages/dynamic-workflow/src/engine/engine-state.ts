/**
 * Move engine.ts to the top of the oxlint max-lines limit (400) to dissolve the apparent link of the engine's private state into this document;
 * the public API is still exported from engine.ts.
 *
 * WorkflowEngine's multiple methods (user-facing artifacts, report, world node and import cache, run) are split into sibling
 * free functions in the modules (engine-artifacts.ts / engine-report.ts / engine-world.ts / engine-settlement.ts).
 * They do not hold their own state; they read the engine's private fields through this handle: the handle is packed by the engine with a closure in the constructor.
 * The fields themselves remain private, so the engine's public surface has zero change; the class remains only a thin layer of assignment methods.
 *
 * Mutable numbers (report count, import gates) are exposed as "read method" + one-to-one write methods, not getters/setters — writes only
 * one way (number only increases, gate only closes); at the cut side, this is clearly stated.
 */

import type { ImportedWorldQueue } from "./imported-cache.js";
import type { ArtifactOp } from "../facade/registry.js";
import type {
  ImportedRunCache,
  InstanceRef,
  JournalStorePort,
  RunEvent,
  RunStopReason,
  WorkflowDriver,
  WorkflowError,
} from "./types.js";

/**
 * The run's final settlement: `completed` (the script returned) /
 * `errored` (a script error; it must not resume) / `stopped` (stopped; can always resume; `error` appears only
 * for `provider` / `interrupted`).
 */
export type RunSettlement =
  | { status: "completed"; artifact: unknown }
  | { status: "errored"; error: WorkflowError }
  | { status: "stopped"; reason: RunStopReason; supersededBy?: string; error?: WorkflowError };

/**
 * The state of a user artifact id within this run: which artifact kind it belongs to, its success count, and (only
 * when set) its normalization spec. All three originate from the journal, so resume reconstruction and live accounting get the same table.
 */
export interface ArtifactIdState {
  kind: ArtifactOp;
  /** Success count (incremented by 1 for each successful content member; the pre-declared value is always 1). */
  versions: number;
  /** canonicalJson of the pre-declared spec (used to judge replay and so on). Absent for content members. */
  spec?: string;
  /** This id is the run's delivery (primary). A run can have more than one id; rebuild it from completed. */
  primary?: true;
}

/** The engine's private state: the sibling module's free functions read the WorkflowEngine private fields through it. */
export interface EngineState {
  readonly runId: string;
  readonly driver: WorkflowDriver;
  readonly journal: JournalStorePort;
  /**
   * The state of each **user artifact** id in this run. On resume it is repaired from journal
   * entries with `kind: "artifact"` and then kept in memory — the success count and version number at the run-facts level, transitioning continuously across resume.
   *
   * ⚠ Note the term: artifact = the user's product, not `RunSettlement.artifact` (the top-level return value).
   */
  readonly artifacts: Map<string, ArtifactIdState>;
  /** amend-resume imported cache (clean data; absent means it was not modified this time). */
  readonly importedCache: ImportedRunCache | undefined;
  /** world consumer imports (the n-th occurrence of the n-th entry). */
  readonly importedWorld: ImportedWorldQueue;

  isRunSettled(): boolean;
  /** The error used when run computation is rejected / thrown. */
  runError(): WorkflowError;
  /** run The Class Failure first-wins; see engine-settlement.ts of settleFailed). */
  failRun(error: WorkflowError): void;
  /** The incident fell journal And again ( Boundary C); The birth phase is filled in the engine leakage. */
  record(event: RunEvent): void;
  /** The only line of the site number. */
  nextOrdinal(siteId: string): number;
  /**
   * Release one replay hit through the first-life settle order (replay-order.ts). Runs `release`
   * immediately outside a resume or for an instance the order does not know.
   */
  holdForReplay(instance: InstanceRef, release: () => void): void;

  /** this run The number of reports published ( REPORT_CAPS.maxItemsPerRun The calculator, through resume and continuously). */
  reportCount(): number;
  /** A report passed the upper limit check, the upcoming stock: counting +1. */
  countReport(): void;

  /** The import cache is closed. */
  importClosed(): boolean;
  /** Closed ( never opened again) */
  closeImport(): void;

  /** put it run to be paid; carry failure recording at the same time run Causes of failure (for example) runError reuse). */
  markSettled(failure?: WorkflowError): void;
  /** Stop all flying ask (The order of the moderator). */
  abortInFlight(error: WorkflowError, emitCancelled: boolean): void;
  /** fulfilled `engine.settled`. */
  resolveSettled(settlement: RunSettlement): void;
}
