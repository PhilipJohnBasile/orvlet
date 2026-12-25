import { ConversationTopicPublisher } from "./conversation-topic-publisher.js";
import { ConversationV4GatewayBinaryCacheMethods } from "./v4-gateway-leaf-binary-cache.js";
import { V4CommandNoopError, V4CommandNotImplementedError } from "./v4-gateway-leaf-errors.js";
import { subscriptionRouteKey } from "./v4-gateway-leaf-wire-helpers.js";
import type { CommandInboxOutcome, UnstartedRunRetry } from "./command-inbox-types.js";
import {
  type CommandAck,
  type CommandsQueryResult,
  type ConversationInputIntent,
  PROTOCOL_V4_LIMITS,
  commandsQueryParamsSchema,
  commandsQueryResultSchema,
  parseCommandEnvelope,
  parseConversationTopic,
  parseSessionsIndexTopic,
  parseWorkspaceConfigTopic,
  v4ConversationUnsubscribeParamsSchema,
} from "@orvlet/shared/orvlet-protocol-v4";


/** The final of a retried run that did not start (specs/interrupted-turns.md, row 3177). */
const UNSTARTED_RUN_DISCARDED_FINAL = {
  status: "failed",
  reasonCode: "fault.command.inputDiscardedOnRestart",
  message: "Input was discarded when the CLI restarted; confirm before resending.",
  result: { type: "inputDisposition", delivery: "startNow" },
} as const;

export abstract class ConversationV4GatewayCommandAdmissionMethods extends ConversationV4GatewayBinaryCacheMethods {
  /** Tasks whose accepted-but-unstarted runs this process already checked (row 3177). */
  private readonly unstartedRunRetryChecked = new Set<string>();

  /**
   * A message queued to a saved thread that is not loaded (specs/queue-to-unloaded-thread.md, row 2418):
   * the thread is resumed first, on the same single-flight path a subscription uses, so the command then
   * finds a loaded session and goes through the unchanged inbox admission. A thread that cannot be
   * resumed (not saved, or the resume failed) is left to the inbox, which answers sessionNotFound.
   */
  private async resumeSavedThreadForMessage(rawParams: unknown): Promise<void> {
    const parsed = parseCommandEnvelope(rawParams);
    if (!parsed.ok || parsed.envelope.type !== "sendText") return;
    const sessionId = parsed.envelope.sessionId;
    if (sessionId === null || this.host.sessionExists(sessionId)) return;
    try {
      await this.ensureColdReadyPublisher(sessionId);
    } catch (error) {
      this.host.onError?.("v4.command.resumeSavedThread", error, { sessionId });
    }
  }

  /** v4/conversation/unsubscribe. */
  override unsubscribe(rawParams: unknown): void {
    const params = v4ConversationUnsubscribeParamsSchema.parse(rawParams);
    const sessionId = parseConversationTopic(params.topic);
    if (sessionId === null) {
      const workspaceId = parseSessionsIndexTopic(params.topic);
      if (workspaceId !== null) {
        this.indexPublishers
          .get(workspaceId)
          ?.unsubscribe(params.subscriptionId, params.connectionId);
        return;
      }
      const configWorkspaceId = parseWorkspaceConfigTopic(params.topic);
      if (configWorkspaceId !== null) {
        this.configPublishers
          .get(configWorkspaceId)
          ?.unsubscribe(params.subscriptionId, params.connectionId);
      }
      return;
    }
    const routeKey = subscriptionRouteKey(params.topic, params.subscriptionId, params.connectionId);
    const state = this.flushStates.get(routeKey);
    if (!state) return;
    if (state?.timer) clearTimeout(state.timer);
    this.flushStates.delete(routeKey);
    // Naked subscriptionId in different topic/connection The old network can be switched first subId
    // Check out the three categories publisher The network will delete other connections. topic + connection must be at the same time.
    this.publishers.get(sessionId)?.unsubscribe(params.subscriptionId, params.connectionId);
  }

  /**
   * v4/command: inbox Sixth judgment; accepted When performing the side effects and returning the final response.
   *
   * There was once"Return immediately to the beginning ACK, The Background settle",
   * causes createSession/forkAssistant The caller cannot result.sessionId (settle Only filling
   * The table, only with commandId repeat to read) — violation
   * "accepted Immediately bringing result". The command side effects themselves are quickly returning ( sendPrompt The Background turn),
   * await Not to take RPC hanging all turn Finished, so the synchronization awaits the end.
   * settle Continuing to strengthen the results duplicate to reinstall.
   */
  override async handleCommand(rawParams: unknown): Promise<CommandAck> {
    // READY Only in the Cold Recovery window; the normal command enters directly inbox, Avoid repeated analytics.
    if (this.readyFlights.size > 0) {
      const parsed = parseCommandEnvelope(rawParams);
      const sessionId = parsed.ok ? parsed.envelope.sessionId : null;
      const ready = sessionId === null ? undefined : this.readyFlights.get(sessionId);
      if (ready) await ready;
    }
    await this.resumeSavedThreadForMessage(rawParams);

    const outcome = await this.inbox.handle(rawParams);
    if (outcome.kind === "ack") return outcome.ack;
    return this.executeAdmitted(outcome);
  }

  /**
   * The one retry of each accepted run of a task that never started (specs/interrupted-turns.md,
   * "Accepted runs that never started", row 3177). Called inside the task's READY window, after
   * hydration and before the restored queue's drain check. Each candidate goes through
   * `CommandInbox.retryUnstartedRun` and, when admitted, through the same execution as any command.
   * A candidate that is not retried is discarded visibly, except when this agent is not the owner
   * or the proposal is stale: then nothing is written. Never throws. A task loaded outside READY
   * gets the same check before its first subscription.
   */
  protected override async retryUnstartedRuns(sessionId: string): Promise<void> {
    if (!this.host.listUnstartedRunRetries) return;
    // Candidates only come from an agent process that ended; one check per task is enough.
    if (this.unstartedRunRetryChecked.has(sessionId)) return;
    const logEpoch = this.publishers.get(sessionId)?.getSnapshot().logEpoch;
    if (!logEpoch) return;
    this.unstartedRunRetryChecked.add(sessionId);
    let retries: UnstartedRunRetry[];
    try {
      retries = await this.host.listUnstartedRunRetries(sessionId, logEpoch);
    } catch (error) {
      this.host.onError?.("v4.command.unstartedRunRetry.list", error, { sessionId });
      return;
    }
    if (retries.length === 0) return;
    for (const retry of retries) {
      try {
        const outcome = await this.inbox.retryUnstartedRun(retry);
        const ack = outcome.kind === "ack" ? outcome.ack : await this.executeAdmitted(outcome);
        // Started, or already answered by a fact this process holds.
        if (ack.status === "accepted" || ack.status === "duplicate") continue;
        // A stale proposal and an agent that is not the owner must not settle the record.
        if (ack.status === "stale" || ack.reasonCode === "retry.notOwner") continue;
        await this.host.discardUnstartedRun?.(retry);
      } catch (error) {
        this.host.onError?.("v4.command.unstartedRunRetry", error, { sessionId });
      }
    }
    // The cached command facts may hold the pending answer of a candidate; read them again.
    this.host.invalidatePersistentCommandFacts?.(sessionId);
  }

  /** Executes a command the inbox admitted and records its final. */
  private async executeAdmitted(
    outcome: Extract<CommandInboxOutcome, { kind: "execute" }>,
  ): Promise<CommandAck> {
    const unstartedRunRetry = outcome.unstartedRunRetry;
    let durableInputIntent: ConversationInputIntent | null = null;
    let settledAck: CommandAck | null = null;
    type CommandFinal = Parameters<typeof outcome.settle>[0];
    const reportError = (scope: string, error: unknown): void => {
      try {
        this.host.onError?.(scope, error);
      } catch {
        // The error observer cannot reverse the damage command final and session FIFO The receipt.
      }
    };
    const runLease = outcome.runLease;
    const settleOnce = (requested: CommandFinal): CommandAck => {
      if (settledAck) return settledAck;
      // Nobody waits for the ack of a retried run. When it does not start, the fact every later
      // query must find is the visible one: the input was discarded on restart.
      const final = unstartedRunRetry && requested.status !== "accepted" ? UNSTARTED_RUN_DISCARDED_FINAL : requested;
      const ack = { ...outcome.ack, ...final };
      outcome.settle(final);
      settledAck = ack;
      // A lease no handler claimed (no turn started) is finished with the command's final.
      if (runLease && !runLease.claimed) runLease.finish(final.status === "accepted" ? "completed" : "notStarted");
      return ack;
    };
    const cancelDurableInput = async (reason: string): Promise<void> => {
      if (unstartedRunRetry) {
        // A retried run that does not start ends as discarded on restart, not as cancelled.
        try {
          await this.host.discardUnstartedRun?.(unstartedRunRetry);
        } catch (discardError) {
          reportError("v4.command.unstartedRunRetry.discard", discardError);
        }
        return;
      }
      if (!durableInputIntent) return;
      try {
        await this.host.cancelCommandInput?.(outcome.envelope, outcome.queueItemId, reason);
      } catch (cancelError) {
        // The original order ACK The real implementation results must be retained; ledger cancel Failure calls the police alone and cannot cover the original mistake.
        reportError("v4.command.input.cancel", cancelError);
      }
    };
    const releaseDurableInput = (
      final: Pick<CommandAck, "status" | "reasonCode" | "message" | "result">,
    ) => {
      if (!durableInputIntent || outcome.envelope.sessionId === null) return;
      try {
        this.inbox.releaseLiveInput(
          {
            sessionId: outcome.envelope.sessionId,
            commandId: durableInputIntent.sourceCommandId,
          },
          { ...outcome.ack, ...final },
        );
      } catch (releaseError) {
        reportError("v4.command.input.release", releaseError);
      }
    };
    try {
      const admission = {
        admissionSeq: outcome.admissionSeq,
        admittedAt: outcome.admittedAt,
        queueItemId: outcome.queueItemId,
        ...(runLease ? { runLease } : {}),
      };
      const admissionPublisher =
        outcome.envelope.type === "createSession"
          ? new ConversationTopicPublisher(`pending-${outcome.envelope.commandId}`, "admission", {
              now: this.now,
            })
          : outcome.envelope.sessionId === null
            ? null
            : this.ensurePublisher(outcome.envelope.sessionId);
      const admissionProjectionBytes = admissionPublisher?.measureInputAdmissionProjectionBytes(
        outcome.envelope,
        admission,
      );
      if (
        admissionProjectionBytes !== null &&
        admissionProjectionBytes !== undefined &&
        admissionProjectionBytes > PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes
      ) {
        return settleOnce({
          status: "failed",
          reasonCode: "proto.payloadTooLarge",
          message: `conversation projection would exceed ${PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes} bytes`,
        });
      }
      durableInputIntent =
        (await this.host.admitCommandInput?.(outcome.envelope, admission)) ?? null;
      if (durableInputIntent && outcome.envelope.sessionId !== null) {
        this.inbox.pinLiveInput(outcome.envelope.sessionId, durableInputIntent);
      }
      const result = await this.host.executeCommand(outcome.envelope, admission);
      // New construction/Side chat commands to take the result meeting switch, avoid taking the father meeting or current App Sets the error to the new session.
      const telemetrySessionId =
        result?.type === "createSession" || result?.type === "createSelectionSideSession"
          ? result.sessionId
          : outcome.envelope.sessionId;
      const memoryEnabled = telemetrySessionId
        ? this.host.getSessionMemoryEnabled?.(telemetrySessionId)
        : undefined;
      const final = {
        status: "accepted" as const,
        ...(result ? { result } : {}),
        ...(memoryEnabled !== undefined ? { memoryEnabled } : {}),
      };
      return settleOnce(final);
    } catch (error) {
      // noop Not a failure (equivalent shift receipt): not entering onError, noop ACK to return.
      if (error instanceof V4CommandNoopError) {
        await cancelDurableInput(error.reasonCode);
        const final = {
          status: "noop" as const,
          reasonCode: error.reasonCode,
        };
        releaseDurableInput(final);
        return settleOnce(final);
      }
      reportError("v4.command.execute", error);
      // carrying reasonCode The error of the field ( V4PromptRejectedError / heldQueueDispositionRequired and then)
      // As it is, client to press guard The error code is divided; otherwise to one executionFailed.
      const domainReasonCode =
        typeof (error as { reasonCode?: unknown } | null)?.reasonCode === "string"
          ? String((error as { reasonCode: string }).reasonCode)
          : null;
      const final = {
        status: "failed" as const,
        reasonCode:
          error instanceof V4CommandNotImplementedError
            ? "fault.command.notImplemented"
            : (domainReasonCode ?? "fault.command.executionFailed"),
        message: error instanceof Error ? error.message : String(error),
      };
      await cancelDurableInput(final.reasonCode);
      releaseDurableInput(final);
      return settleOnce(final);
    } finally {
      if (!settledAck) {
        // publisher/measure/admission Any unusual passing synchronization will jump over settle,
        // Causes the same command Always waiting, with session FIFO cannot continue either admission.
        const final = {
          status: "failed" as const,
          reasonCode: "fault.command.executionFailed",
          message: "command admission terminated before a durable final was recorded",
        };
        releaseDurableInput(final);
        settleOnce(final);
      }
    }
  }

  /** v4/commands/query: same key and handleCommand shared CommandInbox gate. */
  override async queryCommands(rawParams: unknown): Promise<CommandsQueryResult> {
    const params = commandsQueryParamsSchema.parse(rawParams);
    await Promise.all(
      params.commands.map((key) => {
        const ready = key.sessionId === null ? undefined : this.readyFlights.get(key.sessionId);
        return ready;
      }),
    );
    return commandsQueryResultSchema.parse({
      results: await this.inbox.query(params.commands),
    });
  }
}
