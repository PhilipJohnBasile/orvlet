// SIP/2.0 wire format for the Local Host SIP connector (specs/sip-call-control-row1536.md,
// "Transport"): parsing and serializing messages (RFC 3261 §7), compact header names, stream
// framing by Content-Length for TCP, and HTTP-style digest authentication (RFC 2617 / RFC 8760 MD5
// with qop=auth). Pure apart from hashing; no sockets live here.
import { createHash, randomBytes } from "node:crypto";

export interface SipMessage {
  /** Request method, or undefined for a response. */
  method?: string;
  /** Request-URI of a request. */
  uri?: string;
  /** Status code and reason of a response. */
  status?: number;
  reason?: string;
  /** Header name (lower case, compact forms expanded) to its values in order. */
  headers: Map<string, string[]>;
  body: string;
}

const COMPACT: Readonly<Record<string, string>> = {
  i: "call-id",
  m: "contact",
  e: "content-encoding",
  l: "content-length",
  c: "content-type",
  f: "from",
  s: "subject",
  k: "supported",
  t: "to",
  v: "via",
  r: "refer-to",
  b: "referred-by",
  o: "event",
};

/** Canonical capitalisation for the headers this connector writes. */
const CANONICAL: Readonly<Record<string, string>> = {
  "call-id": "Call-ID",
  cseq: "CSeq",
  "www-authenticate": "WWW-Authenticate",
  "proxy-authenticate": "Proxy-Authenticate",
  "proxy-authorization": "Proxy-Authorization",
  "max-forwards": "Max-Forwards",
  "record-route": "Record-Route",
  "refer-to": "Refer-To",
  "referred-by": "Referred-By",
  "user-agent": "User-Agent",
  "content-length": "Content-Length",
  "content-type": "Content-Type",
};

export function canonicalHeaderName(name: string): string {
  const lower = name.toLowerCase();
  return CANONICAL[lower] ?? lower.replace(/(^|-)([a-z])/gu, (_match, dash: string, letter: string) => `${dash}${letter.toUpperCase()}`);
}

/** Headers whose values may be comma-joined lists (RFC 3261 §7.3.1); others keep commas. */
const LIST_HEADERS = new Set(["via", "route", "record-route", "contact", "allow", "supported"]);

function splitList(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === '"' && value[index - 1] !== "\\") quoted = !quoted;
    else if (!quoted && char === "<") depth += 1;
    else if (!quoted && char === ">") depth -= 1;
    else if (!quoted && depth === 0 && char === ",") {
      parts.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(value.slice(start).trim());
  return parts.filter(Boolean);
}

export function parseSipWire(text: string): SipMessage {
  const split = text.indexOf("\r\n\r\n");
  const head = split >= 0 ? text.slice(0, split) : text;
  const rest = split >= 0 ? text.slice(split + 4) : "";
  // Header folding (RFC 3261 §7.3.1): a line starting with whitespace continues the previous one.
  const lines = head.replace(/\r\n[ \t]+/gu, " ").split("\r\n");
  const first = lines[0] ?? "";
  const headers = new Map<string, string[]>();
  for (const line of lines.slice(1)) {
    const at = line.indexOf(":");
    if (at <= 0) continue;
    const raw = line.slice(0, at).trim().toLowerCase();
    const name = COMPACT[raw] ?? raw;
    const value = line.slice(at + 1).trim();
    const values = LIST_HEADERS.has(name) ? splitList(value) : [value];
    headers.set(name, [...(headers.get(name) ?? []), ...values]);
  }
  const length = Number(headers.get("content-length")?.[0] ?? rest.length);
  const body = Buffer.from(rest, "utf8").subarray(0, Number.isFinite(length) ? length : 0).toString("utf8");
  const response = /^SIP\/2\.0\s+(\d{3})\s*(.*)$/u.exec(first);
  if (response) return { status: Number(response[1]), reason: response[2] ?? "", headers, body };
  const request = /^([A-Z]+)\s+(\S+)\s+SIP\/2\.0$/u.exec(first);
  if (!request) throw new Error("Not a SIP/2.0 message.");
  return { method: request[1]!, uri: request[2]!, headers, body };
}

export function header(message: SipMessage, name: string): string | undefined {
  return message.headers.get(name.toLowerCase())?.[0];
}

export function headers(message: SipMessage, name: string): string[] {
  return message.headers.get(name.toLowerCase()) ?? [];
}

export function serializeSip(message: SipMessage): string {
  const first = message.method ? `${message.method} ${message.uri} SIP/2.0` : `SIP/2.0 ${message.status} ${message.reason ?? ""}`.trimEnd();
  const lines = [first];
  for (const [name, values] of message.headers) {
    if (name === "content-length") continue;
    for (const value of values) lines.push(`${canonicalHeaderName(name)}: ${value}`);
  }
  lines.push(`Content-Length: ${Buffer.byteLength(message.body, "utf8")}`);
  return `${lines.join("\r\n")}\r\n\r\n${message.body}`;
}

/**
 * Splits a TCP byte stream into whole SIP messages by Content-Length (RFC 3261 §18.3). Keep-alive
 * CRLFs between messages are dropped. Returns the complete messages and the unconsumed remainder.
 */
export function frameSipStream(buffer: Buffer): { messages: string[]; rest: Buffer } {
  const messages: string[] = [];
  let offset = 0;
  for (;;) {
    while (offset + 1 < buffer.length && buffer[offset] === 13 && buffer[offset + 1] === 10) offset += 2;
    const end = buffer.indexOf("\r\n\r\n", offset, "latin1");
    if (end < 0) break;
    const head = buffer.subarray(offset, end).toString("utf8");
    const match = /^(?:content-length|l)[ \t]*:[ \t]*(\d+)/imu.exec(head);
    const length = match ? Number(match[1]) : 0;
    if (length > 1_000_000) throw new Error("A SIP message body over 1 MB is refused.");
    const total = end + 4 + length;
    if (buffer.length < total) break;
    messages.push(buffer.subarray(offset, total).toString("utf8"));
    offset = total;
  }
  return { messages, rest: buffer.subarray(offset) };
}

/** A header parameter such as `tag` or `branch` (`;name=value`). */
export function headerParam(value: string | undefined, name: string): string | undefined {
  if (!value) return undefined;
  const outside = value.includes(">") ? value.slice(value.lastIndexOf(">")) : value;
  const match = new RegExp(`;\\s*${name}=([^;,\\s>]+)`, "iu").exec(outside);
  return match?.[1];
}

/** The URI inside `<…>` of a name-addr, or the bare addr-spec. */
export function addressUri(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const angle = /<([^>]+)>/u.exec(value);
  return (angle?.[1] ?? value.split(";")[0] ?? "").trim() || undefined;
}

export function randomToken(bytes = 8): string {
  return randomBytes(bytes).toString("hex");
}

export interface DigestChallenge {
  realm: string;
  nonce: string;
  opaque?: string;
  algorithm?: string;
  qop?: string;
}

export function parseDigestChallenge(value: string | undefined): DigestChallenge | null {
  if (!value || !/^digest\s/iu.test(value)) return null;
  const fields = new Map<string, string>();
  for (const match of value.slice(6).matchAll(/([a-zA-Z-]+)\s*=\s*(?:"([^"]*)"|([^,\s]+))/gu)) {
    fields.set(match[1]!.toLowerCase(), match[2] ?? match[3] ?? "");
  }
  const realm = fields.get("realm");
  const nonce = fields.get("nonce");
  if (realm === undefined || !nonce) return null;
  return {
    realm,
    nonce,
    ...(fields.get("opaque") !== undefined ? { opaque: fields.get("opaque")! } : {}),
    ...(fields.get("algorithm") ? { algorithm: fields.get("algorithm")! } : {}),
    ...(fields.get("qop") ? { qop: fields.get("qop")! } : {}),
  };
}

const md5 = (text: string) => createHash("md5").update(text, "utf8").digest("hex");

/**
 * The Authorization value answering a digest challenge. Only MD5 (the SIP default) is offered; a
 * challenge asking for another algorithm is refused rather than answered with a weaker one.
 */
export function digestAuthorization(input: {
  challenge: DigestChallenge;
  method: string;
  uri: string;
  username: string;
  password: string;
  nonceCount: number;
  cnonce?: string;
}): string {
  const { challenge } = input;
  const algorithm = challenge.algorithm ?? "MD5";
  if (algorithm.toUpperCase() !== "MD5") throw new Error(`The SIP server asked for digest algorithm ${algorithm}, which this connector does not offer.`);
  const ha1 = md5(`${input.username}:${challenge.realm}:${input.password}`);
  const ha2 = md5(`${input.method}:${input.uri}`);
  const qop = challenge.qop?.split(",").map((entry) => entry.trim()).includes("auth") ? "auth" : undefined;
  const nc = input.nonceCount.toString(16).padStart(8, "0");
  const cnonce = input.cnonce ?? randomToken(8);
  const response = qop ? md5(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${challenge.nonce}:${ha2}`);
  const parts = [
    `username="${input.username}"`,
    `realm="${challenge.realm}"`,
    `nonce="${challenge.nonce}"`,
    `uri="${input.uri}"`,
    `response="${response}"`,
    `algorithm=MD5`,
    ...(challenge.opaque !== undefined ? [`opaque="${challenge.opaque}"`] : []),
    ...(qop ? [`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`] : []),
  ];
  return `Digest ${parts.join(", ")}`;
}

/** Checks a digest Authorization header (used by the loopback fixture server, and tests). */
export function verifyDigestAuthorization(input: { authorization: string; method: string; password: string; nonce: string; realm: string }): boolean {
  const fields = new Map<string, string>();
  for (const match of input.authorization.replace(/^digest\s+/iu, "").matchAll(/([a-zA-Z-]+)\s*=\s*(?:"([^"]*)"|([^,\s]+))/gu)) {
    fields.set(match[1]!.toLowerCase(), match[2] ?? match[3] ?? "");
  }
  if (fields.get("nonce") !== input.nonce || fields.get("realm") !== input.realm) return false;
  const ha1 = md5(`${fields.get("username") ?? ""}:${input.realm}:${input.password}`);
  const ha2 = md5(`${input.method}:${fields.get("uri") ?? ""}`);
  const qop = fields.get("qop");
  const expected = qop
    ? md5(`${ha1}:${input.nonce}:${fields.get("nc") ?? ""}:${fields.get("cnonce") ?? ""}:${qop}:${ha2}`)
    : md5(`${ha1}:${input.nonce}:${ha2}`);
  return expected === fields.get("response");
}
