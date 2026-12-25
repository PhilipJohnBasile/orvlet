import type { CommandAck, CommandEnvelope, CommandKey, ConversationInputIntent } from "@orvlet/shared/orvlet-protocol-v4";


/** guard decision result: refusal (optimistic) or noop (the later one is silent). */
export type GuardDecision =
  | { verdict: "allow" }
  | { verdict: "stale"; reasonCode: string; message?: string }
  | { verdict: "reject"; reasonCode: string; message?: string }
  | { verdict: "noop"; reasonCode: string; result?: CommandAck["result"] };

/**
 * A run the owning Host admitted (specs/role-budget-administration.md, "Run admission"). The handler
 * that starts the turn claims it and finishes it when the turn ends; an unclaimed lease is finished by
 * the gateway with the command's final. `finish` settles the Host reservation exactly once.
 */
export interface RunAdmissionLease {
  /** Tools the admitted run may not use; merged into the turn-scoped disallow list. */
  readonly toolDisallowlist?: readonly string[];
  /** The run must start now: a busy task refuses it instead of queueing it past the admission. */
  readonly startNowOnly: boolean;
  /** True once a handler owns the finish (it started a turn). */
  claimed: boolean;
  finish(outcome: "completed" | "failed" | "cancelled" | "notStarted"): void;
}

export type RunAdmissionDecision =
  | { verdict: "allow"; lease?: RunAdmissionLease }
  | { verdict: "reject"; reasonCode: string; message: string };

/**
 * Identity of an accepted run that never started (specs/interrupted-turns.md, "Accepted runs that
 * never started", row 3177). `admittedSequence` and `admittedAt` are assigned by the store when the
 * durable input is first written and never change, so a later record under the same command id is
 * another run.
 */
export interface UnstartedRunIdentity {
  sessionId: string;
  commandId: string;
  /** The durable input id, `queue_<commandId>`. */
  queueItemId: string;
  admittedSequence: number;
  admittedAt: number;
}

/** A proposal to retry such a run once, made by the run of the task named by `logEpoch`. */
export interface UnstartedRunRetry extends UnstartedRunIdentity {
  logEpoch: string;
  /** The stored command. The inbox validates it again; it is never trusted as typed. */
  command: unknown;
}

export type UnstartedRunRetryRefusal =
  | "retry.notOwner"
  | "retry.identityMismatch"
  | "retry.started"
  | "retry.superseded"
  | "retry.alreadyRetried";

export type UnstartedRunRetryClaim =
  | { verdict: "claimed" }
  | { verdict: "refused"; reasonCode: UnstartedRunRetryRefusal; message?: string };

export type PersistentLookup = (key: CommandKey) => Promise<CommandAck | null> | CommandAck | null;

export interface CommandInboxHost {
  /** Current session revision; an unknown session returns null (createSession uses a null sessionId). */
  getRevision(sessionId: string): number | null;
  /** The present session is projected; CAS must be tested first epoch, Re-examination revision. */
  getLogEpoch(sessionId: string): string | null;
  /** row-targeting command of entity/action The Source resolver The judgment. */
  validateRowTarget?(envelope: CommandEnvelope): GuardDecision;
  /** The business guard (product-protocol guard id). The absence of all is released. */
  guard?(envelope: CommandEnvelope): GuardDecision;
  /** The following echo order is the persistence fact priority; the achievement must be accurately matched sourceCommandId. */
  lookupScheduledCommand?: PersistentLookup;
  lookupTranscriptCommand?: PersistentLookup;
  lookupTimelineCommand?: PersistentLookup;
  lookupChildCommand?: PersistentLookup;
  lookupDiscardedCommand?: PersistentLookup;
  /**
   * Host run admission, asked inside the per-session admission gate after every other check, so the
   * CLI admission order is unchanged. Null means the command does not start a run. A throw rejects.
   */
  admitRun?(envelope: CommandEnvelope): Promise<RunAdmissionDecision | null>;
  /**
   * The durable claim of the one retry of an accepted run that never started, made by the session
   * owner inside the per-session admission gate. `claimed` means the retry marker was written by
   * this call; every other outcome refuses. Absent means this agent cannot retry.
   */
  claimUnstartedRunRetry?(retry: UnstartedRunRetry): Promise<UnstartedRunRetryClaim>;
  now?(): number;
}

export interface InFlightEntry {
  ack: CommandAck;
  final: Promise<CommandAck>;
  resolveFinal: (ack: CommandAck) => void;
}

export type CommandFinal = Pick<
  CommandAck,
  "status" | "reasonCode" | "message" | "result" | "memoryEnabled"
>;

export interface LiveInputEntry {
  ack: CommandAck;
  intent: ConversationInputIntent;
}

export type CommandInboxOutcome =
  | { kind: "ack"; ack: CommandAck }
  | {
      kind: "execute";
      envelope: CommandEnvelope;
      ack: CommandAck;
      /** CLI The sequence admission the order of authority; to build it ConversationInputIntent. */
      admissionSeq: number;
      admittedAt: number;
      queueItemId: string;
      /** The Host's run admission for this command, when it starts a run under a policy. */
      runLease?: RunAdmissionLease;
      /** Set when this is the one retry of an accepted run that never started. */
      unstartedRunRetry?: UnstartedRunIdentity;
      /** After the completion of the execution, the final recharge. must be called once, to be used for release per-session admission gate. */
      settle: (final: CommandFinal) => void;
    };
