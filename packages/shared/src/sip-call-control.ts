// SIP call-control state machine (specs/sip-call-control-row1536.md). Pure: SIP message parsing
// into call events, authenticated deduplicated admission, and the one visible state per call.
// Event signatures are verified by `sip-call-control-node.ts`; no transport or listener lives here.
import { z } from "zod";

export const SIP_EVENT_KINDS = [
  "invite",
  "ringing",
  "remote-accepted",
  "transfer-requested",
  "transfer-acknowledged",
  "transfer-completed",
  "transfer-failed",
  "bye",
  "cancel",
] as const;
export type SipEventKind = (typeof SIP_EVENT_KINDS)[number];

export const sipCallEventSchema = z
  .object({
    /** Call-ID + CSeq + method: a retransmission carries the same id and is deduplicated. */
    id: z.string().min(1).max(300),
    callId: z.string().min(1).max(200),
    kind: z.enum(SIP_EVENT_KINDS),
    from: z.string().max(300).optional(),
    /** For transfer-requested: the Refer-To target, shown before any approval. */
    referTo: z.string().max(300).optional(),
  })
  .strict();
export type SipCallEvent = z.infer<typeof sipCallEventSchema>;

/** Canonical string the node signer/verifier HMACs. Field order is fixed. */
export function canonicalSipEvent(event: SipCallEvent): string {
  return [event.id, event.callId, event.kind, event.from ?? "", event.referTo ?? ""].join("\n");
}

function headerValue(headers: ReadonlyMap<string, string>, name: string): string | undefined {
  return headers.get(name.toLowerCase());
}

/** Parse one SIP request or response (the loopback user-agent fixture speaks plain SIP text). */
export function parseSipMessage(text: string): SipCallEvent {
  const lines = text.split(/\r?\n/u);
  const first = (lines[0] ?? "").trim();
  const headers = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const at = line.indexOf(":");
    if (at > 0) headers.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
  }
  const callId = headerValue(headers, "call-id") ?? headerValue(headers, "i");
  const cseqRaw = headerValue(headers, "cseq") ?? "";
  const [cseqNum = "", cseqMethod = ""] = cseqRaw.split(/\s+/u);
  if (!callId || !cseqNum) throw new Error("A SIP message needs Call-ID and CSeq headers.");
  const from = headerValue(headers, "from") ?? headerValue(headers, "f");
  const response = /^SIP\/2\.0\s+(\d{3})\b/u.exec(first);
  let kind: SipEventKind;
  let token: string;
  if (response) {
    const code = Number(response[1]);
    token = `${code}-${cseqMethod}`;
    if (code === 180) kind = "ringing";
    else if (code === 200 && cseqMethod === "INVITE") kind = "remote-accepted";
    else if (code === 202 && cseqMethod === "REFER") kind = "transfer-acknowledged";
    else throw new Error(`Unsupported SIP response ${code} for ${cseqMethod || "unknown CSeq"}.`);
  } else {
    const method = first.split(/\s+/u)[0] ?? "";
    token = method;
    if (method === "INVITE") kind = "invite";
    else if (method === "REFER") kind = "transfer-requested";
    else if (method === "BYE") kind = "bye";
    else if (method === "CANCEL") kind = "cancel";
    else if (method === "NOTIFY") {
      const body = text.slice(text.indexOf("\n\n") >= 0 ? text.indexOf("\n\n") : text.indexOf("\r\n\r\n"));
      const final = /SIP\/2\.0\s+(\d{3})\b/u.exec(body) ?? /SIP\/2\.0\s+(\d{3})\b/u.exec(text.split(/\r?\n\r?\n/u)[1] ?? "");
      if (!final) throw new Error("A transfer NOTIFY must carry the final response code in its body.");
      kind = Number(final[1]) >= 200 && Number(final[1]) < 300 ? "transfer-completed" : "transfer-failed";
      token = `NOTIFY-${final[1]}`;
    } else throw new Error(`Unsupported SIP method "${method}".`);
  }
  return sipCallEventSchema.parse({
    id: `${callId}|${cseqNum}|${token}`,
    callId,
    kind,
    ...(from ? { from } : {}),
    ...(headerValue(headers, "refer-to") ? { referTo: headerValue(headers, "refer-to") } : {}),
  });
}

export const SIP_CALL_STATES = ["idle", "ringing", "in-call", "transfer-acknowledged", "transferred", "ended"] as const;
export type SipCallState = (typeof SIP_CALL_STATES)[number];

export const SIP_CALL_STATE_LABELS: Readonly<Record<SipCallState, string>> = {
  idle: "No call",
  ringing: "Incoming call ringing",
  "in-call": "In call",
  // An acknowledged transfer is never displayed as a completed human handoff.
  "transfer-acknowledged": "Transfer requested — not yet handed off",
  transferred: "Transferred",
  ended: "Call ended",
};

export type SipAdmissionRefusal = "unsigned-or-forged" | "duplicate" | "revoked" | "unknown-call" | "out-of-order";

export interface SipApplyResult {
  accepted: boolean;
  refusal?: SipAdmissionRefusal;
  state: SipCallState;
  label: string;
  /** Set when a transfer failed and the call continues: the failure stays visible. */
  notice?: string;
}

const MAX_SEEN_EVENTS = 1000;

/**
 * One owner per decision: remote events enter only through `applyEvent` (signed, deduplicated,
 * in order); local decisions only through acceptCall/rejectCall/approveTransfer/hangUp.
 */
export class SipCallController {
  private stateValue: SipCallState = "idle";
  private callIdValue: string | undefined;
  private seen = new Set<string>();
  private revoked = false;
  private approvedTransferTarget: string | undefined;
  private pendingReferTo: string | undefined;

  get state(): SipCallState {
    return this.stateValue;
  }

  get label(): string {
    return SIP_CALL_STATE_LABELS[this.stateValue];
  }

  get callId(): string | undefined {
    return this.callIdValue;
  }

  /** Revoked authorization ends admission at once; the visible state is left as it was. */
  revoke(): void {
    this.revoked = true;
  }

  private result(accepted: boolean, refusal?: SipAdmissionRefusal, notice?: string): SipApplyResult {
    return { accepted, ...(refusal ? { refusal } : {}), state: this.stateValue, label: this.label, ...(notice ? { notice } : {}) };
  }

  applyEvent(event: SipCallEvent, signatureValid: boolean): SipApplyResult {
    if (!signatureValid) return this.result(false, "unsigned-or-forged");
    if (this.revoked) return this.result(false, "revoked");
    if (this.seen.has(event.id)) return this.result(false, "duplicate");
    if (event.kind !== "invite" && event.callId !== this.callIdValue) return this.result(false, "unknown-call");
    const legal: Partial<Record<SipCallState, readonly SipEventKind[]>> = {
      idle: ["invite"],
      ringing: ["ringing", "remote-accepted", "cancel", "bye"],
      "in-call": ["transfer-requested", "transfer-acknowledged", "bye"],
      "transfer-acknowledged": ["transfer-completed", "transfer-failed", "bye"],
      transferred: ["bye"],
      ended: ["invite"],
    };
    if (!(legal[this.stateValue] ?? []).includes(event.kind)) return this.result(false, "out-of-order");
    // A remote transfer request is admitted as a proposal only; acknowledgment still needs the
    // local approval of its exact target (approveTransfer) before the state can move.
    if (event.kind === "transfer-acknowledged" && !this.approvedTransferTarget) return this.result(false, "out-of-order");
    this.seen.add(event.id);
    if (this.seen.size > MAX_SEEN_EVENTS) this.seen = new Set([...this.seen].slice(-MAX_SEEN_EVENTS));
    switch (event.kind) {
      case "invite":
        this.callIdValue = event.callId;
        this.approvedTransferTarget = undefined;
        this.pendingReferTo = undefined;
        this.stateValue = "ringing";
        return this.result(true);
      case "ringing":
        return this.result(true);
      case "remote-accepted":
        this.stateValue = "in-call";
        return this.result(true);
      case "transfer-requested":
        this.pendingReferTo = event.referTo;
        return this.result(true, undefined, event.referTo ? `Transfer to ${event.referTo} was requested and needs your approval.` : "A transfer was requested and needs your approval.");
      case "transfer-acknowledged":
        this.stateValue = "transfer-acknowledged";
        return this.result(true);
      case "transfer-completed":
        this.stateValue = "transferred";
        return this.result(true);
      case "transfer-failed":
        this.stateValue = "in-call";
        this.approvedTransferTarget = undefined;
        return this.result(true, undefined, "The transfer failed; the call is still with you.");
      case "bye":
      case "cancel":
        this.stateValue = "ended";
        return this.result(true);
    }
  }

  acceptCall(): SipApplyResult {
    if (this.stateValue !== "ringing") return this.result(false, "out-of-order");
    this.stateValue = "in-call";
    return this.result(true);
  }

  rejectCall(): SipApplyResult {
    if (this.stateValue !== "ringing") return this.result(false, "out-of-order");
    this.stateValue = "ended";
    return this.result(true);
  }

  /** Approve a transfer to one named target. Without this, no acknowledgment can move the state. */
  approveTransfer(target: string): SipApplyResult {
    if (this.stateValue !== "in-call" || !target.trim()) return this.result(false, "out-of-order");
    if (this.pendingReferTo !== undefined && target.trim() !== this.pendingReferTo) return this.result(false, "out-of-order");
    this.approvedTransferTarget = target.trim();
    return this.result(true, undefined, `Transfer to ${this.approvedTransferTarget} approved; waiting for the other side.`);
  }

  hangUp(): SipApplyResult {
    if (this.stateValue === "idle" || this.stateValue === "ended") return this.result(false, "out-of-order");
    this.stateValue = "ended";
    return this.result(true);
  }
}
