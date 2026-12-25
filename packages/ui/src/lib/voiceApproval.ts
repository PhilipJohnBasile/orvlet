// Approval by voice in voice conversation mode (specs/voice-conversation.md, "Approval by voice").
// Pure. Voice answers only ordinary tool permission requests, only with their one-time options, and
// only when the user allowed it; everything else stays on screen.
import type { PendingInteraction, PermissionRequestPayload } from "@orvlet/shared/orvlet-protocol-v4";
import { resolveRemoteApproval } from "@/remote-control/remoteControlProjection.js";

export type VoiceApprovalCommand = "approve" | "deny";

const APPROVE = new Set(["approve", "approve it", "approve once", "yes approve", "i approve"]);
const DENY = new Set(["deny", "deny it", "reject", "decline", "no deny"]);

/** The whole utterance, lowercase, without punctuation. */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** "approve" / "deny" when the whole utterance is one of the commands; "yes" and "no" alone are not. */
export function parseVoiceApprovalCommand(text: string): VoiceApprovalCommand | null {
  const normalized = normalize(text);
  if (APPROVE.has(normalized)) return "approve";
  if (DENY.has(normalized)) return "deny";
  return null;
}

export interface VoiceApprovalTarget {
  interactionId: string;
  approveOptionId: string;
  denyOptionId: string;
}

/**
 * The request voice may answer, or null. Null when the setting is off, when the request is not a
 * tool permission request, and for every Full-access-class or security-sensitive request (a sandbox
 * escape, high or critical risk, a request marked high risk, Computer Use, secret files, or one
 * without a one-time allow); for those neither approve nor deny is taken by voice.
 */
export function resolveVoiceApprovalTarget(input: {
  enabled: boolean;
  sessionId: string;
  interaction: PendingInteraction;
}): VoiceApprovalTarget | null {
  if (!input.enabled) return null;
  const { interaction } = input;
  if (interaction.kind !== "permission" || interaction.payload.kind !== "permission") return null;
  const permission = { ...interaction, payload: interaction.payload as PermissionRequestPayload };
  const options = resolveRemoteApproval(input.sessionId, permission);
  if (options.needsMac || !options.approve || !options.deny) return null;
  return { interactionId: interaction.interactionId, approveOptionId: options.approve, denyOptionId: options.deny };
}
