// Egress for a change of AI (specs/multi-ai-chat.md, row 3230): refuses a switch or handoff that Work offline or the
// restricted profile forbids, tells the user which provider receives the conversation, and records every transfer in
// the connection log (counts only).
import type { ExternalAgentPort } from "@orvlet/contracts";
import type { AiAttribution } from "@orvlet/shared/ai-participants";
import { aiEgressAuditEntry, aiEgressLogRecord, evaluateAiEgress, type AiEgressNotice } from "@orvlet/shared/ai-egress";
import { currentOfflineModeState, recordNetworkAuditEntry } from "@orvlet/shared/offline-guard";
import { loadRestrictedProfileStateSync } from "@orvlet/shared/restricted-profile-node";
import type { AgentRuntimeInternal } from "../internal.js";
import { aiOfExternalAgent, aiOfOrvletModel } from "./ai-runs.js";

const previousAi = new WeakMap<AgentRuntimeInternal, AiAttribution>();

/** The AI that carried the task before a switch, kept for the egress record. */
export function rememberPreviousAi(runtime: AgentRuntimeInternal, previous: ExternalAgentPort | undefined): void {
  previousAi.set(runtime, previous ? aiOfExternalAgent(previous) : aiOfOrvletModel(undefined, runtime.getSessionModelSelection()));
}

function policy(): { workOffline: boolean; restrictedProfile: boolean } {
  let restrictedProfile = false;
  try {
    restrictedProfile = loadRestrictedProfileStateSync().active;
  } catch {
    restrictedProfile = false;
  }
  return { workOffline: currentOfflineModeState()?.isOffline() ?? false, restrictedProfile };
}

/** Throws the refusal (and records it) when the policy forbids sending the conversation to `port`. */
export function refuseAiEgressIfNotAllowed(
  runtime: AgentRuntimeInternal,
  port: ExternalAgentPort,
  previous: ExternalAgentPort | undefined,
): void {
  const from = previous ? aiOfExternalAgent(previous) : aiOfOrvletModel(undefined, runtime.getSessionModelSelection());
  const to = aiOfExternalAgent(port);
  const decision = evaluateAiEgress(from, to, policy());
  if (decision.allowed) return;
  recordNetworkAuditEntry(
    aiEgressAuditEntry(aiEgressLogRecord(from, to, { includedMessages: 0, excludedPrivateMessages: 0, redactedSecrets: 0 }, Date.now()), "blocked", process.pid),
  );
  throw new Error(decision.reason);
}

/**
 * Checks and records the transfer of a handoff to `to` right before it is sent. Returns the notice naming the
 * receiving provider (undefined when the same AI continues).
 */
export function recordAiHandoffTransfer(
  runtime: AgentRuntimeInternal,
  to: AiAttribution,
  counts: { includedMessages: number; excludedPrivateMessages: number; redactedSecrets: number },
): AiEgressNotice | undefined {
  const from = previousAi.get(runtime) ?? aiOfOrvletModel(undefined, runtime.getSessionModelSelection());
  const decision = evaluateAiEgress(from, to, policy());
  const record = aiEgressLogRecord(from, to, counts, Date.now());
  if (!decision.allowed) {
    recordNetworkAuditEntry(aiEgressAuditEntry(record, "blocked", process.pid));
    throw new Error(decision.reason);
  }
  recordNetworkAuditEntry(aiEgressAuditEntry(record, "allowed", process.pid));
  return decision.notice;
}
