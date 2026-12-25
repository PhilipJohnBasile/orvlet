import { lookupScheduledAdmission } from "./scheduled-admission.js";
import { createExternalTurnFaultError } from "@orvlet/core";
import { lookupGlobalCreateSessionCommand } from "../orvlet-protocol-v4/create-session-command-fact.js";
import { V4CommandNotImplementedError, type V4GatewayHost } from "../orvlet-protocol-v4/v4-gateway.js";
import type { SessionId } from "@orvlet/contracts";
import { isConversationInputAdmissionCommand } from "./v4-bridge-input-admission.js";
import type { V4GatewayBridgeReferences } from "./v4-bridge-reference-contracts.js";
import { createRunAdmissionHook } from "./run-admission-port.js";
import { assertSessionNotDrivenElsewhere } from "../app/session-driver-lease.js";
import { sessionDriverLeaseOptionsFor } from "./session-terminal-handoff.js";
import { recordHasActiveTurn } from "./turn-interruption-host.js";
import type { OrvletProtocolSessionRecord } from "./server-types.js";
import type { UnstartedRunRetry } from "../orvlet-protocol-v4/command-inbox-types.js";
import {
  claimUnstartedRunRetry,
  discardUnstartedRun,
  listUnstartedRunRetries,
  type UnstartedRunRetryOwner,
} from "./unstarted-run-retry-owner.js";

export function createV4GatewayCommandHooks(deps: V4GatewayBridgeReferences): Pick<V4GatewayHost,
  | "executeCommand"
  | "admitCommandInput"
  | "cancelCommandInput"
  | "terminateTurnForProjectionFault"
  | "lookupScheduledCommand"
  | "lookupTranscriptCommand"
  | "lookupTimelineCommand"
  | "lookupChildCommand"
  | "lookupDiscardedCommand"
  | "invalidatePersistentCommandFacts"
  | "admitRun"
  | "listUnstartedRunRetries"
  | "claimUnstartedRunRetry"
  | "discardUnstartedRun"
> {
  const { context, persistentCommands, getCoreHost, getNativeExecutor } = deps;
  // Accepted runs that never started (specs/interrupted-turns.md, row 3177). A proposal remembers
  // the task record it was made for: only the agent still holding that record may claim it.
  const retryProposals = new WeakMap<UnstartedRunRetry, OrvletProtocolSessionRecord>();
  const retryOwner = (proposedFor?: OrvletProtocolSessionRecord): UnstartedRunRetryOwner => ({
    store: context.deps.sessionStore,
    assertOwner: (sessionId) => {
      context.assertServing?.();
      const record = context.sessions.get(sessionId);
      if (!record || (proposedFor && record !== proposedFor)) {
        throw new Error("The task owner changed before the retry was claimed.");
      }
    },
    assertNotDrivenElsewhere: async (sessionId) => {
      const lease = sessionDriverLeaseOptionsFor(context);
      if (lease) await assertSessionNotDrivenElsewhere(lease, sessionId);
    },
    workspaceOf: (sessionId) => context.sessions.get(sessionId)?.workspace ?? null,
    isTurnRunning: (sessionId) => {
      const record = context.sessions.get(sessionId);
      return record ? recordHasActiveTurn(record) : false;
    },
  });
  return {
    listUnstartedRunRetries: async (sessionId, logEpoch) => {
      const record = context.sessions.get(sessionId);
      if (!record) return [];
      const retries = await listUnstartedRunRetries(retryOwner(record), sessionId, logEpoch);
      for (const retry of retries) retryProposals.set(retry, record);
      return retries;
    },
    claimUnstartedRunRetry: async (retry) => {
      const proposedFor = retryProposals.get(retry);
      if (!proposedFor) {
        return { verdict: "refused", reasonCode: "retry.notOwner", message: "This agent did not propose the retry." };
      }
      return claimUnstartedRunRetry(retryOwner(proposedFor), retry);
    },
    discardUnstartedRun: async (run) => {
      await discardUnstartedRun(retryOwner(), run);
      persistentCommands.invalidate(run.sessionId);
    },
    admitRun: createRunAdmissionHook(context),
    executeCommand: (envelope, admission) =>
      getNativeExecutor().supports(envelope.type)
        ? getNativeExecutor().execute(envelope, admission)
        : Promise.reject(new V4CommandNotImplementedError(envelope.type)),
    admitCommandInput: async (envelope, admission) => {
      // Only hidden composer Can’t stop the old child Type access must be earlier than
      // ledger/enter the history of writing; detached child no record Only check the data, not activate the second runtime.
      if (
        envelope.sessionId &&
        (isConversationInputAdmissionCommand(envelope.type) ||
          envelope.type === "resumeGoal" ||
          envelope.type === "sendQueuedNow" ||
          envelope.type === "forkAssistant" ||
          envelope.type === "createSelectionSideSession")
      ) {
        const taskType =
          context.sessions.get(envelope.sessionId)?.taskType ??
          (await context.deps.sessionStore?.getSession(envelope.sessionId as SessionId))?.taskType;
        if (taskType === "subagent_child") {
          throw Object.assign(new Error("Subagent sessions are read-only"), {
            reasonCode: "guard.subagentReadOnly",
          });
        }
      }
      if (!isConversationInputAdmissionCommand(envelope.type)) return null;
      if (!envelope.sessionId) return null;
      return (await getCoreHost().admitInputCommand?.(envelope, envelope.sessionId, admission)) ?? null;
    },
    cancelCommandInput: async (envelope, queueItemId, reason) => {
      if (!envelope.sessionId) return;
      await getCoreHost().cancelInputCommand?.(envelope.sessionId, queueItemId, reason);
    },
    terminateTurnForProjectionFault: (sessionId, reasonCode) => {
      const record = context.sessions.get(sessionId);
      const controller = record?.activeAbortController;
      if (!controller || controller.signal.aborted) return;
      // Projects over 16MiB The continuation of the production will only allow all the follow-up snapshot No one can be encoded.
      // gateway Atoms reject cross-border events and register protocol fault, Now calls a single stop model here turn;
      // abort The normal final is responsible for release active lock, cannot be gateway Fake over the level TurnError.
      controller.abort(createExternalTurnFaultError(reasonCode));
    },
    // commands/query persistence fallback: same session First search for inert construction index, followed by four sources
    // Sharing the index; anchor/marker/child/discarded Write to go record Updated the increase.
    lookupScheduledCommand: (key) => lookupScheduledAdmission(context.deps.sessionStore, key),
    lookupTranscriptCommand: (key) =>
      key.sessionId === null
        ? lookupGlobalCreateSessionCommand(context.deps.sessionStore, key.commandId)
        : persistentCommands.lookup("transcript", key),
    lookupTimelineCommand: (key) => persistentCommands.lookup("timeline", key),
    lookupChildCommand: (key) => persistentCommands.lookup("child", key),
    lookupDiscardedCommand: (key) => persistentCommands.lookup("discarded", key),
    invalidatePersistentCommandFacts: (sessionId) => persistentCommands.invalidate(sessionId),
    // gateway The total volume is completed/checksum Examination, only complete bytes The Atomic Written artifact.
  };
}
