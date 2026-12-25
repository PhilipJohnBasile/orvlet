// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { SessionId, UsageStorePort } from "@orvlet/contracts";
import {
  orvletAdmitRunResponseSchema,
  orvletProtocolMethods,
  orvletSettleRunResponseSchema,
  RUN_ADMISSION_COMMAND_TYPES,
  RUN_ADMISSION_ENV,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import type { CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import type { RunAdmissionDecision, RunAdmissionLease } from "../orvlet-protocol-v4/command-inbox-types.js";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

const ADMIT_TIMEOUT_MS = 10_000;
const SETTLE_TIMEOUT_MS = 10_000;

const isRunCommand = (type: CommandEnvelope["type"]): type is (typeof RUN_ADMISSION_COMMAND_TYPES)[number] =>
  (RUN_ADMISSION_COMMAND_TYPES as readonly string[]).includes(type);

/**
 * Host run admission (specs/role-budget-administration.md, "Run admission"). Before the CommandInbox
 * admits a command that starts a run, the owning Local Host is asked; it is the only policy owner.
 * The agent measures the run's actual tokens from its own usage store (the provider-reported counts)
 * and settles the Host reservation exactly once when the run ends. Without the Host flag only a
 * relayed member message (one naming a person) is refused, because no policy owner can admit it.
 */
export function createRunAdmissionHook(
  context: OrvletProtocolAgentServerContext,
): (envelope: CommandEnvelope) => Promise<RunAdmissionDecision | null> {
  const hostAdmits = (context.deps.env ?? process.env)[RUN_ADMISSION_ENV] === "1";
  const usageStore = () => context.deps.sessionStore as Partial<UsageStorePort> | undefined;

  /**
   * Tokens the provider reported for every model request of this task that started at or after
   * `since` (input, cached input and output, as each response's usage said). Undefined when the
   * store cannot answer or a request has no reported usage yet, so the run settles as unreported.
   */
  const readRunTokens = async (sessionId: string, since: number): Promise<number | undefined> => {
    const store = usageStore();
    if (!store?.queryModelUsageSince) return undefined;
    try {
      const usage = await store.queryModelUsageSince({ sessionID: sessionId as SessionId, since });
      if (usage.unknownRequests > 0) return undefined;
      return Number.isSafeInteger(usage.totalTokens) && usage.totalTokens >= 0 ? usage.totalTokens : undefined;
    } catch {
      return undefined;
    }
  };

  // Commands for a cold task wait for its resume before the inbox, so the live record is the owner.
  const workspaceOf = (sessionId: string): OrvletWorkspaceRef | null => context.sessions.get(sessionId)?.workspace ?? null;

  return async (envelope) => {
    if (!isRunCommand(envelope.type) || envelope.sessionId === null) return null;
    const principal = (envelope.payload as { runPrincipal?: { personId: string } } | undefined)?.runPrincipal;
    if (!hostAdmits) {
      return principal
        ? { verdict: "reject", reasonCode: "policy.unavailable", message: "This runtime has no run policy owner, so a member's message cannot start a run." }
        : null;
    }
    const sessionId = envelope.sessionId;
    const workspace = workspaceOf(sessionId);
    if (!workspace) {
      return { verdict: "reject", reasonCode: "policy.unavailable", message: "The task's project could not be read, so the run policy could not be checked." };
    }
    // Requests of this run start after this instant; the settlement sums what the provider reported for them.
    const runStartedAt = Date.now();
    let response;
    try {
      response = await context.requestClient(
        orvletProtocolMethods.interactionAdmitRun,
        {
          requestId: envelope.commandId,
          sessionId,
          workspace,
          commandType: envelope.type,
          ...(principal ? { principal } : {}),
        },
        orvletAdmitRunResponseSchema,
        { timeoutMs: ADMIT_TIMEOUT_MS },
      );
    } catch (error) {
      // Only "method not found" proves an older Host without a policy owner.
      if (error instanceof ProtocolRequestError && error.code === -32601 && !principal) return null;
      throw error;
    }
    if (response.verdict === "reject") return response;
    if (response.requireMemoryOff && context.sessions.get(sessionId)?.memoryEnabled === true) {
      return {
        verdict: "reject",
        reasonCode: "policy.memoryOn",
        message: "Memory is turned off for you on this Mac. Turn off memory for this task, then send again.",
      };
    }
    const reservationId = response.reservationId;
    if (!reservationId && !response.toolDisallowlist?.length && !response.startNowOnly) return { verdict: "allow" };
    let finished = false;
    const lease: RunAdmissionLease = {
      ...(response.toolDisallowlist?.length ? { toolDisallowlist: response.toolDisallowlist } : {}),
      startNowOnly: Boolean(reservationId) || response.startNowOnly === true,
      claimed: false,
      finish(outcome) {
        if (finished) return;
        finished = true;
        if (!reservationId) return;
        void (async () => {
          let actualTokens: number | undefined;
          if (outcome !== "notStarted") actualTokens = await readRunTokens(sessionId, runStartedAt);
          await context.requestClient(
            orvletProtocolMethods.interactionSettleRun,
            {
              reservationId,
              sessionId,
              workspace,
              outcome,
              ...(actualTokens !== undefined ? { actualTokens } : {}),
            },
            orvletSettleRunResponseSchema,
            { timeoutMs: SETTLE_TIMEOUT_MS },
          );
        })().catch((error: unknown) => {
          // The reservation stays open on the Host and counted: an unsettled run is visible, never erased.
          context.logger?.warn("Run settlement did not reach the Host; the reservation stays open", {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      },
    };
    return { verdict: "allow", lease };
  };
}
