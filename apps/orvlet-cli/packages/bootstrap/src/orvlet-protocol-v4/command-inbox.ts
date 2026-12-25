// Command inbox: unified order admission with the search entry point.
// Three kinds of facts are strictly separated: in-flight / live input is pinned forever; only settled entries go into the 512/session LRU.
import type { CommandAck, CommandEnvelope, CommandKey, ConversationInputIntent } from "@orvlet/shared/orvlet-protocol-v4";
import { PROTOCOL_V4_LIMITS, parseCommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import { decideCommandAdmission } from "./command-inbox-decision.js";
import type {
  CommandInboxHost,
  InFlightEntry,
  LiveInputEntry,
  CommandInboxOutcome,
  UnstartedRunRetry,
} from "./command-inbox-types.js";
import { askRunAdmission } from "./command-inbox-run-admission.js";
import {
  claimUnstartedRunRetry,
  unstartedRunRetryEnvelope,
  unstartedRunRetryMismatch,
} from "./command-inbox-unstarted-retry.js";
import { AsyncGateRegistry } from "./command-inbox-gates.js";

// createSession and null sessionId query to the whole bar.
const GLOBAL_BUCKET = "@global";

export function queueItemIdForCommand(commandId: string): string {
  return `queue_${commandId}`;
}

export class CommandInbox {
  private readonly inFlight = new Map<string, Map<string, InFlightEntry>>();
  private readonly liveInputs = new Map<string, Map<string, LiveInputEntry>>();
  private readonly settled = new Map<string, Map<string, CommandAck>>();
  private readonly admissionSeq = new Map<string, number>();
  private readonly keyGates = new AsyncGateRegistry();
  private readonly sessionGates = new AsyncGateRegistry();

  constructor(private readonly host: CommandInboxHost) {}

  async handle(raw: unknown): Promise<CommandInboxOutcome> {
    const parsed = parseCommandEnvelope(raw);
    if (!parsed.ok) {
      return this.ackOnly({
        commandId: this.extractCommandId(raw),
        status: "rejected",
        reasonCode: "proto.invalidPayload",
        message: parsed.error.message,
        revisionAtDecision: 0,
      });
    }
    return this.admit(parsed.envelope, null);
  }

  /**
   * The one retry of an accepted run that never started (specs/interrupted-turns.md, "Accepted runs
   * that never started", row 3177). It is admitted like any command: the same gates, the same
   * order, the same guards and Host run admission. The differences are that its durable facts are
   * judged by the owner's claim instead of the cached command facts, and that the claim must
   * succeed before anything is executed.
   */
  async retryUnstartedRun(retry: UnstartedRunRetry): Promise<CommandInboxOutcome> {
    const envelope = unstartedRunRetryEnvelope(retry, queueItemIdForCommand);
    if (!envelope) return this.ackOnly(unstartedRunRetryMismatch(retry));
    return this.admit(envelope, retry);
  }

  private async admit(
    envelope: CommandEnvelope,
    retry: UnstartedRunRetry | null,
  ): Promise<CommandInboxOutcome> {
    const key = { sessionId: envelope.sessionId, commandId: envelope.commandId };
    const bucketKey = this.bucketKey(envelope.sessionId);
    const releaseKey = await this.keyGates.acquire(this.keyGateKey(key));

    try {
      const pinned = this.inFlight.get(bucketKey)?.get(envelope.commandId);
      if (pinned) { const final = await pinned.final; return this.ackOnly(this.retryAck(await this.host.lookupScheduledCommand?.(key) ?? final)); }
      const existing = retry ? this.lookupHeld(key) : await this.lookupExact(key);
      if (existing) return this.ackOnly(this.retryAck(existing));

      // The fixed lock: key gate → per-session admission gate. session gate have to settle,
      // Therefore, with session differently commandId using CLI Real implementation admission the order of sequence.
      const releaseSession = await this.sessionGates.acquire(bucketKey);
      try {
        // Waiting session gate During this time, the previous command may be added to the key The facts of the persistence.
        const afterWaitPinned = this.inFlight.get(bucketKey)?.get(envelope.commandId);
        if (afterWaitPinned) {
          releaseSession();
          const final = await afterWaitPinned.final;
          return this.ackOnly(this.retryAck(await this.host.lookupScheduledCommand?.(key) ?? final));
        }
        const afterWait = retry ? this.lookupHeld(key) : await this.lookupExact(key);
        if (afterWait) {
          releaseSession();
          return this.ackOnly(this.retryAck(afterWait));
        }

        const decision = decideCommandAdmission(this.host, envelope);
        if (decision.kind === "ack") {
          if (decision.remember) this.rememberSettled(bucketKey, envelope.commandId, decision.ack);
          releaseSession();
          return this.ackOnly(decision.ack);
        }

        // The one retry of an accepted run that never started: the owner's durable claim comes
        // after every unchanged check, so a refusal above spends nothing, and before execution.
        if (retry) {
          const refused = await claimUnstartedRunRetry(this.host, retry, decision.ack.revisionAtDecision);
          if (refused) {
            releaseSession();
            return this.ackOnly(refused);
          }
        }

        // Host run admission (specs/role-budget-administration.md, "Run admission"), asked last
        // inside the session gate so admission order and earlier refusals are unchanged.
        const admitted = await askRunAdmission(this.host, envelope, decision.ack.revisionAtDecision);
        if (admitted.kind === "ack") {
          releaseSession();
          return this.ackOnly(admitted.ack);
        }
        const runLease = admitted.lease;

        const nextAdmissionSeq = (this.admissionSeq.get(bucketKey) ?? 0) + 1;
        const admittedAt = this.host.now?.() ?? Date.now();
        this.admissionSeq.set(bucketKey, nextAdmissionSeq);
        let resolveFinal!: (ack: CommandAck) => void;
        const final = new Promise<CommandAck>((resolve) => {
          resolveFinal = resolve;
        });
        const entry: InFlightEntry = { ack: decision.ack, final, resolveFinal };
        this.mapFor(this.inFlight, bucketKey).set(envelope.commandId, entry);

        // The old list LRU will be >512 The line churn The elimination is still in place/Command in the team, then
        // query return unknown, Re-execute the new order first pin, Released again key gate.
        releaseKey();
        let settled = false;
        return {
          kind: "execute",
          envelope,
          ack: decision.ack,
          admissionSeq: nextAdmissionSeq,
          admittedAt,
          queueItemId: queueItemIdForCommand(envelope.commandId),
          ...(runLease ? { runLease } : {}),
          ...(retry
            ? {
                unstartedRunRetry: {
                  sessionId: retry.sessionId,
                  commandId: retry.commandId,
                  queueItemId: retry.queueItemId,
                  admittedSequence: retry.admittedSequence,
                  admittedAt: retry.admittedAt,
                },
              }
            : {}),
          settle: (final) => {
            if (settled) return;
            settled = true;
            const live = this.liveInputs.get(bucketKey)?.get(envelope.commandId);
            const ack = {
              ...decision.ack,
              ...final,
            };
            this.inFlight.get(bucketKey)?.delete(envelope.commandId);
            if (live) {
              live.ack = ack;
            } else {
              this.rememberSettled(bucketKey, envelope.commandId, ack);
            }
            // on the way duplicate Take the past admission ACK, fork/create No yet child
            // result and then return, ACK Lost repetitive trials will navigate failure key The request must be shared
            // final promise, and being released session FIFO I saw the same end.
            entry.resolveFinal(ack);
            releaseSession();
          },
        };
      } catch (error) {
        releaseSession();
        throw error;
      }
    } catch (error) {
      return this.ackOnly(this.queryUnavailableAck(key, error));
    } finally {
      // execute The road is already pin after early release; release Other routes are released here.
      releaseKey();
    }
  }

  /** 1..64 The upper layer schema by gateway Examination; there is a parallel survey and maintenance Promise.all Enter the order. */
  async query(
    keys: readonly CommandKey[],
  ): Promise<Array<{ key: CommandKey; result: CommandAck | "unknown" }>> {
    return Promise.all(keys.map((key) => this.queryOne(key)));
  }

  /** queue/guide admission after pin The same complete intent; settled churn Do not touch it. */
  pinLiveInput(sessionId: string, intent: ConversationInputIntent, ack?: CommandAck): void {
    const bucketKey = this.bucketKey(sessionId);
    const inFlightAck = this.inFlight.get(bucketKey)?.get(intent.sourceCommandId)?.ack;
    this.mapFor(this.liveInputs, bucketKey).set(intent.sourceCommandId, {
      intent,
      ack: ack ??
        inFlightAck ?? {
          commandId: intent.sourceCommandId,
          status: "accepted",
          revisionAtDecision: 0,
        },
    });
    this.settled.get(bucketKey)?.delete(intent.sourceCommandId);
  }

  /** queue/guide entered transcript, cancelled or dissolved pin, and can be transferred to the end settled LRU. */
  releaseLiveInput(key: CommandKey, finalAck?: CommandAck): void {
    const bucketKey = this.bucketKey(key.sessionId);
    const live = this.liveInputs.get(bucketKey)?.get(key.commandId);
    this.liveInputs.get(bucketKey)?.delete(key.commandId);
    if (finalAck ?? live?.ack) {
      this.rememberSettled(bucketKey, key.commandId, finalAck ?? live!.ack);
    }
  }

  hasPinnedSessionState(sessionId: string): boolean {
    const bucketKey = this.bucketKey(sessionId);
    return (
      (this.inFlight.get(bucketKey)?.size ?? 0) > 0 ||
      (this.liveInputs.get(bucketKey)?.size ?? 0) > 0
    );
  }

  /**
   * Resident After the activation, inbox must also return CLI Cold start state. in-flight/live facts not cleared,
   * The calling party must consider them as a recycling protection condition; settled can still from durable transcript/timeline The source.
   */
  clearSession(sessionId: string): boolean {
    const bucketKey = this.bucketKey(sessionId);
    if (this.hasPinnedSessionState(sessionId)) return false;
    this.inFlight.delete(bucketKey);
    this.liveInputs.delete(bucketKey);
    this.settled.delete(bucketKey);
    this.admissionSeq.delete(bucketKey);
    return true;
  }

  private async queryOne(
    key: CommandKey,
  ): Promise<{ key: CommandKey; result: CommandAck | "unknown" }> {
    const releaseKey = await this.keyGates.acquire(this.keyGateKey(key));
    try {
      return { key, result: (await this.lookupExact(key)) ?? "unknown" };
    } catch (error) {
      return { key, result: this.queryUnavailableAck(key, error) };
    } finally {
      releaseKey();
    }
  }

  private async lookupExact(key: CommandKey): Promise<CommandAck | null> {
    const bucketKey = this.bucketKey(key.sessionId);
    const inflight = this.inFlight.get(bucketKey)?.get(key.commandId);
    const inFlightFinal = inflight ? await inflight.final : null;
    const scheduled = await this.host.lookupScheduledCommand?.(key);
    if (scheduled) return scheduled;
    if (inFlightFinal) return inFlightFinal;
    const live = this.liveInputs.get(bucketKey)?.get(key.commandId);
    if (live) return live.ack;
    const settled = this.settled.get(bucketKey)?.get(key.commandId);
    if (settled) {
      this.touchSettled(bucketKey, key.commandId, settled);
      return settled;
    }

    for (const lookup of [
      this.host.lookupTranscriptCommand,
      this.host.lookupTimelineCommand,
      this.host.lookupChildCommand,
      this.host.lookupDiscardedCommand,
    ]) {
      const found = await lookup?.(key);
      if (found) return found;
    }
    return null;
  }

  /**
   * Facts this process holds for a command (a live input or a settled result). A retry reads only
   * these: its durable facts are re-read by the owner's claim, not taken from the cached index.
   */
  private lookupHeld(key: CommandKey): CommandAck | null {
    const bucketKey = this.bucketKey(key.sessionId);
    return (
      this.liveInputs.get(bucketKey)?.get(key.commandId)?.ack ??
      this.settled.get(bucketKey)?.get(key.commandId) ??
      null
    );
  }

  private retryAck(ack: CommandAck): CommandAck {
    // failed It is a final fact, not to be duplicate The condition covered UI/Service errors are acceptable.
    return ack.status === "failed" ? ack : { ...ack, status: "duplicate" };
  }

  private queryUnavailableAck(key: CommandKey, _error: unknown): CommandAck {
    return {
      commandId: key.commandId,
      status: "failed",
      reasonCode: "fault.command.queryUnavailable",
      revisionAtDecision: key.sessionId === null ? 0 : (this.host.getRevision(key.sessionId) ?? 0),
    };
  }

  private ackOnly(ack: CommandAck): CommandInboxOutcome {
    return { kind: "ack", ack };
  }

  private bucketKey(sessionId: string | null): string {
    return sessionId ?? GLOBAL_BUCKET;
  }

  private keyGateKey(key: CommandKey): string {
    return `${this.bucketKey(key.sessionId)}\0${key.commandId}`;
  }

  private mapFor<T>(store: Map<string, Map<string, T>>, bucketKey: string): Map<string, T> {
    let bucket = store.get(bucketKey);
    if (!bucket) {
      bucket = new Map();
      store.set(bucketKey, bucket);
    }
    return bucket;
  }

  private touchSettled(bucketKey: string, commandId: string, ack: CommandAck): void {
    const bucket = this.mapFor(this.settled, bucketKey);
    bucket.delete(commandId);
    bucket.set(commandId, ack);
  }

  private rememberSettled(bucketKey: string, commandId: string, ack: CommandAck): void {
    const bucket = this.mapFor(this.settled, bucketKey);
    bucket.delete(commandId);
    bucket.set(commandId, ack);
    while (bucket.size > PROTOCOL_V4_LIMITS.idempotencyTablePerSession) {
      const oldest = bucket.keys().next().value;
      if (oldest === undefined) break;
      bucket.delete(oldest);
    }
  }

  private extractCommandId(raw: unknown): string {
    if (typeof raw === "object" && raw !== null && "commandId" in raw) {
      const id = (raw as { commandId: unknown }).commandId;
      if (typeof id === "string") return id;
    }
    return "";
  }
}
