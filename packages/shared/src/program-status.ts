// Program Status Protocol (OSC 7501) codec (specs/program-status-osc7501.md). Pure: formats the
// reports the Orvlet CLI sends and validates reports read from other programs. A report that breaks
// any rule is discarded whole; nothing here keeps arbitrary terminal text.

export const PROGRAM_STATUS_OSC = 7501;
export const PROGRAM_STATUS_STATES = ["idle", "working", "done", "blocked", "error", "clear"] as const;
export type ProgramStatusState = (typeof PROGRAM_STATUS_STATES)[number];
export const PROGRAM_STATUS_KINDS = ["permission", "question", "auth"] as const;
export type ProgramStatusKind = (typeof PROGRAM_STATUS_KINDS)[number];

export interface ProgramStatusReport {
  state: ProgramStatusState;
  kind?: ProgramStatusKind;
  progress?: number;
  app?: string;
  id?: string;
  title?: string;
  msg?: string;
}

const ESC = "\u001b";
/** `OSC 7501 ; ? ST`: asks the terminal whether it reads program status. */
export const PROGRAM_STATUS_QUERY = `${ESC}]7501;?${ESC}\\`;
/** The answer a supporting terminal gives (Orvlet's terminal panes send exactly this). */
export const PROGRAM_STATUS_SUPPORT_REPLY = `${ESC}]7501;?${ESC}\\`;

const MAX_SEQUENCE_BYTES = 4096;
const MAX_KEY_BYTES = 16;
const MAX_MSG_ENCODED = 2732;
const MAX_MSG_DECODED = 2048;
const MAX_TITLE_ENCODED = 256;
const MAX_TITLE_DECODED = 192;
const APP = /^[A-Za-z0-9_.+-]{1,32}$/u;
const SEGMENT = /^[A-Za-z0-9_.+-]{1,32}$/u;
const KEY = /^[a-z]+$/u;
const VALUE = /^[A-Za-z0-9_.,+/=-]*$/u;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;
// eslint-disable-next-line no-control-regex -- Decoded text must not carry control characters.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

const encoder = new TextEncoder();
const byteLength = (value: string) => encoder.encode(value).length;

function encodeText(value: string): string {
  let binary = "";
  for (const byte of encoder.encode(value)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Standard base64 of UTF-8, padding optional; undefined when invalid, too long or with controls. */
function decodeText(value: string, maxEncoded: number, maxDecoded: number): string | undefined {
  if (value.length > maxEncoded || !BASE64.test(value)) return undefined;
  const body = value.replace(/=+$/u, "");
  if (body.length % 4 === 1) return undefined;
  let binary: string;
  try {
    binary = atob(body + "=".repeat((4 - (body.length % 4)) % 4));
  } catch {
    return undefined;
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (bytes.length > maxDecoded) return undefined;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  return CONTROL.test(text) ? undefined : text;
}

function validId(value: string): boolean {
  if (byteLength(value) > 128) return false;
  const segments = value.split("/");
  return segments.length <= 8 && segments.every((segment) => SEGMENT.test(segment));
}

/**
 * The full escape sequence for one report, terminated with `ESC \`. Throws on a value the protocol
 * would discard, so the CLI never sends an invalid report.
 */
export function formatProgramStatus(report: ProgramStatusReport): string {
  const pairs = [`state=${report.state}`];
  if (report.kind) {
    if (report.state !== "blocked") throw new Error("kind is only used with blocked");
    pairs.push(`kind=${report.kind}`);
  }
  if (report.progress !== undefined) {
    if (!Number.isInteger(report.progress) || report.progress < 0 || report.progress > 100) throw new Error("progress must be 0–100");
    pairs.push(`progress=${report.progress}`);
  }
  if (report.app !== undefined) {
    if (!APP.test(report.app)) throw new Error("invalid app");
    pairs.push(`app=${report.app}`);
  }
  if (report.id !== undefined) {
    if (!validId(report.id)) throw new Error("invalid id");
    pairs.push(`id=${report.id}`);
  }
  for (const [key, max] of [["title", MAX_TITLE_DECODED], ["msg", MAX_MSG_DECODED]] as const) {
    const value = report[key];
    if (value === undefined) continue;
    if (CONTROL.test(value) || byteLength(value) > max) throw new Error(`invalid ${key}`);
    pairs.push(`${key}=${encodeText(value)}`);
  }
  const sequence = `${ESC}]${PROGRAM_STATUS_OSC};${pairs.join(":")}${ESC}\\`;
  if (byteLength(sequence) > MAX_SEQUENCE_BYTES) throw new Error("report too long");
  return sequence;
}

/**
 * Parses an OSC body after `7501;` (the terminator removed). Returns the report, or null when it
 * must be ignored (no or unknown state, an invalid or oversize field, a support query).
 */
export function parseProgramStatus(data: string): ProgramStatusReport | null {
  if (byteLength(data) + 8 > MAX_SEQUENCE_BYTES) return null;
  if (data.trim().startsWith("?")) return null;
  const fields = new Map<string, string>();
  for (const rawPair of data.split(":")) {
    const equals = rawPair.indexOf("=");
    if (equals < 0) continue;
    const key = rawPair.slice(0, equals).trim();
    const value = rawPair.slice(equals + 1).trim();
    if (byteLength(key) > MAX_KEY_BYTES) return null;
    if (!KEY.test(key) || !VALUE.test(value)) continue;
    fields.set(key, value);
  }
  const state = fields.get("state");
  if (!state || !(PROGRAM_STATUS_STATES as readonly string[]).includes(state)) return null;
  const report: ProgramStatusReport = { state: state as ProgramStatusState };
  const kind = fields.get("kind");
  if (kind !== undefined) {
    if (!(PROGRAM_STATUS_KINDS as readonly string[]).includes(kind)) return null;
    if (report.state === "blocked") report.kind = kind as ProgramStatusKind;
  }
  const progress = fields.get("progress");
  if (progress !== undefined) {
    if (!/^\d{1,3}$/u.test(progress) || Number(progress) > 100) return null;
    if (report.state === "working" || report.state === "blocked") report.progress = Number(progress);
  }
  const app = fields.get("app");
  if (app !== undefined) {
    if (!APP.test(app)) return null;
    report.app = app;
  }
  const id = fields.get("id");
  if (id !== undefined) {
    if (!validId(id)) return null;
    report.id = id;
  }
  const title = fields.get("title");
  if (title !== undefined) {
    const decoded = decodeText(title, MAX_TITLE_ENCODED, MAX_TITLE_DECODED);
    if (decoded === undefined) return null;
    report.title = decoded;
  }
  const msg = fields.get("msg");
  if (msg !== undefined) {
    const decoded = decodeText(msg, MAX_MSG_ENCODED, MAX_MSG_DECODED);
    if (decoded === undefined) return null;
    report.msg = decoded;
  }
  return report;
}

/** Whether an OSC body (after `7501;`) is a terminal's answer to the support query. */
export function isProgramStatusSupportReply(data: string): boolean {
  return data.trim().startsWith("?");
}
