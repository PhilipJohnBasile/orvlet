// Configuration, status types and pure message builders of the Local Host SIP connector
// (specs/sip-call-control-row1536.md, "Transport"). No sockets or timers live here.
import { addressUri, header, headerParam, headers, serializeSip, type SipMessage } from "./sipWire.js";
import type { Peer } from "./sipTransport.js";

export interface SipConnectorConfig {
  /** Registrar / outbound proxy host name or address the user configured. */
  server: string;
  port: number;
  transport: "udp" | "tcp";
  /** SIP user (the address-of-record user part) and its digest password. */
  username: string;
  password: string;
  /** Digest user name when it differs from `username`. */
  authUsername?: string;
  /** SIP domain of the address of record; defaults to `server`. */
  domain?: string;
  /** Requested registration lifetime (60–3600 s; default 300). */
  expiresSeconds?: number;
  /** RFC 3261 T1 in milliseconds (default 500). Tests shorten it. */
  t1Ms?: number;
}

export type SipConnectorPhase = "disconnected" | "connecting" | "registered" | "failed";

export interface SipConnectorEventRecord {
  at: number;
  /** The SIP start line (method or status), never headers or bodies. */
  summary: string;
  accepted: boolean;
  refusal?: string;
  state: string;
}

export interface SipConnectorStatus {
  phase: SipConnectorPhase;
  server?: string;
  transport?: "udp" | "tcp";
  username?: string;
  registeredUntil?: number;
  error?: string;
  /** The last admitted or refused events (bounded), newest last. */
  events: SipConnectorEventRecord[];
}

/** The one call this connector serves; Orvlet is the called party (UAS). */
export interface SipDialog {
  callId: string;
  localTag: string;
  remoteTag: string;
  remoteUri: string;
  remoteTarget: string;
  routeSet: string[];
  localCseq: number;
  invite: SipMessage;
  inviteSource: Peer;
  /** The final response sent for the INVITE (retransmitted until ACK on UDP). */
  finalResponse?: string;
  confirmed: boolean;
  terminated: boolean;
}

export const SIP_USER_AGENT = "Orvlet-LocalHost-SIP/1";
export const SIP_ALLOW = "INVITE, ACK, CANCEL, BYE, REFER, NOTIFY, OPTIONS";

export function validateSipConnectorConfig(config: SipConnectorConfig): void {
  if (!config.server.trim() || /[\s<>;]/u.test(config.server)) throw new Error("Enter the SIP server host name or address.");
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error("The SIP port must be 1–65535.");
  if (config.transport !== "udp" && config.transport !== "tcp") throw new Error("The SIP transport must be UDP or TCP.");
  if (!/^[A-Za-z0-9._~!$&'()*+,;=%-]{1,64}$/u.test(config.username)) throw new Error("Enter the SIP user name.");
  if (!config.password) throw new Error("Enter the SIP password.");
  if (config.expiresSeconds !== undefined && (config.expiresSeconds < 60 || config.expiresSeconds > 3600)) {
    throw new Error("The registration lifetime must be 60–3600 seconds.");
  }
}

export function buildSipRequest(method: string, uri: string, fields: Array<[string, string]>): SipMessage {
  const map = new Map<string, string[]>();
  for (const [name, value] of fields) map.set(name, [...(map.get(name) ?? []), value]);
  map.set("max-forwards", ["70"]);
  map.set("user-agent", [SIP_USER_AGENT]);
  return { method, uri, headers: map, body: "" };
}

/** A response to a request the server sent; `toTag` is added to To when it has none yet. */
export function sipResponseTo(
  request: SipMessage,
  statusCode: number,
  reason: string,
  extra: Array<[string, string]> = [],
  body = "",
  toTag?: string,
): string {
  const map = new Map<string, string[]>();
  map.set("via", headers(request, "via"));
  map.set("from", [header(request, "from") ?? ""]);
  const to = header(request, "to") ?? "";
  map.set("to", [toTag && !headerParam(to, "tag") ? `${to};tag=${toTag}` : to]);
  map.set("call-id", [header(request, "call-id") ?? ""]);
  map.set("cseq", [header(request, "cseq") ?? ""]);
  map.set("user-agent", [SIP_USER_AGENT]);
  for (const [name, value] of extra) map.set(name, [...(map.get(name) ?? []), value]);
  if (body) map.set("content-type", ["application/sdp"]);
  return serializeSip({ status: statusCode, reason, headers: map, body });
}

/**
 * Signalling only: Orvlet answers with an inactive audio description on its own address and plays
 * or records nothing (media is outside this row).
 */
export function inactiveSdpAnswer(address: string): string {
  const session = Date.now();
  return [
    "v=0",
    `o=orvlet ${session} ${session} IN IP4 ${address}`,
    "s=Orvlet",
    `c=IN IP4 ${address}`,
    "t=0 0",
    "m=audio 9 RTP/AVP 0",
    "a=rtpmap:0 PCMU/8000",
    "a=inactive",
    "",
  ].join("\r\n");
}

/** A request inside the dialog (BYE, REFER): Orvlet's From is the INVITE's To with its tag. */
export function inDialogSipRequest(
  dialog: SipDialog,
  method: string,
  extra: Array<[string, string]>,
  via: string,
  contactUri: string,
): SipMessage {
  const local = `<${addressUri(header(dialog.invite, "to")) ?? contactUri}>;tag=${dialog.localTag}`;
  const remote = `<${dialog.remoteUri}>${dialog.remoteTag ? `;tag=${dialog.remoteTag}` : ""}`;
  dialog.localCseq += 1;
  return buildSipRequest(method, dialog.remoteTarget, [
    ["via", via],
    ...dialog.routeSet.slice().reverse().map((route): [string, string] => ["route", route]),
    ["from", local],
    ["to", remote],
    ["call-id", dialog.callId],
    ["cseq", `${dialog.localCseq} ${method}`],
    ["contact", `<${contactUri}>`],
    ...extra,
  ]);
}

/** The dialog an admitted INVITE opens. */
export function dialogFromInvite(invite: SipMessage, source: Peer, localTag: string): SipDialog {
  const from = header(invite, "from") ?? "";
  return {
    callId: header(invite, "call-id") ?? "",
    localTag,
    remoteTag: headerParam(from, "tag") ?? "",
    remoteUri: addressUri(from) ?? "",
    remoteTarget: addressUri(header(invite, "contact")) ?? addressUri(from) ?? "",
    routeSet: headers(invite, "record-route"),
    localCseq: 100 + Math.floor(Math.random() * 1000),
    invite,
    inviteSource: source,
    confirmed: false,
    terminated: false,
  };
}
