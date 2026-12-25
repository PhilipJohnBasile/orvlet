// FETCH data of the account connectors' IMAP reader: the ENVELOPE structure, addresses and the
// key/value pairs of a FETCH response (RFC 3501 §7.4.2). Untrusted; malformed data is refused.
import { decodeEncodedWords } from "./mime.js";
import { ImapProtocolError, imapString, type ImapValue } from "./imapProtocol.js";

export interface ImapEnvelope {
  date: string | null;
  subject: string;
  from: string;
  to: string;
  cc: string;
  messageId: string;
}

export interface ImapFetchItem {
  sequence: number;
  uid: number;
  internalDate: number;
  size: number;
  envelope?: ImapEnvelope;
  body?: Buffer;
}

const text = (value: ImapValue | undefined, max = 2_000): string => decodeEncodedWords(imapString(value) ?? "").replace(/[\r\n\t]+/gu, " ").trim().slice(0, max);

function formatAddresses(value: ImapValue | undefined): string {
  if (value === null || value === undefined) return "";
  if (!Array.isArray(value)) throw new ImapProtocolError("The mail server sent an invalid address list.");
  const parts: string[] = [];
  for (const address of value.slice(0, 50)) {
    if (!Array.isArray(address) || address.length !== 4) throw new ImapProtocolError("The mail server sent an invalid address.");
    const name = text(address[0], 200);
    const mailbox = imapString(address[2]) ?? "";
    const host = imapString(address[3]) ?? "";
    if (!mailbox && !host) continue; // group syntax markers
    const email = host ? `${mailbox}@${host}` : mailbox;
    parts.push(name ? `${name} <${email}>` : email);
  }
  return parts.join(", ").slice(0, 4_000);
}

export function parseEnvelope(value: ImapValue | undefined): ImapEnvelope {
  if (!Array.isArray(value) || value.length < 10) throw new ImapProtocolError("The mail server sent an invalid ENVELOPE.");
  return {
    date: imapString(value[0]),
    subject: text(value[1]),
    from: formatAddresses(value[2]),
    to: formatAddresses(value[5]),
    cc: formatAddresses(value[6]),
    messageId: text(value[9], 998),
  };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** `17-Jul-1996 02:44:25 -0700` (the day may be space-padded) → epoch ms, or 0. */
export function parseInternalDate(value: string): number {
  const match = /^\s*(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})\s*$/u.exec(value);
  if (!match) return 0;
  const month = MONTHS.indexOf(match[2]!.toLowerCase());
  if (month < 0) return 0;
  const offsetMinutes = (match[7] === "-" ? -1 : 1) * (Number(match[8]) * 60 + Number(match[9]));
  const utc = Date.UTC(Number(match[3]), month, Number(match[1]), Number(match[4]), Number(match[5]), Number(match[6]));
  return utc - offsetMinutes * 60_000;
}

/** `* <n> FETCH (UID 4 RFC822.SIZE 12 …)` → its items. */
export function parseFetch(tokens: readonly ImapValue[]): ImapFetchItem | null {
  if (tokens[1] !== "FETCH" && String(tokens[1]).toUpperCase() !== "FETCH") return null;
  const sequence = Number(tokens[0]);
  const list = tokens[2];
  if (!Number.isSafeInteger(sequence) || !Array.isArray(list) || list.length % 2 !== 0) {
    throw new ImapProtocolError("The mail server sent an invalid FETCH response.");
  }
  const item: ImapFetchItem = { sequence, uid: 0, internalDate: 0, size: 0 };
  for (let index = 0; index < list.length; index += 2) {
    const key = String(list[index]).toUpperCase();
    const value = list[index + 1];
    if (key === "UID") item.uid = Number(imapString(value));
    else if (key === "RFC822.SIZE") item.size = Number(imapString(value));
    else if (key === "INTERNALDATE") item.internalDate = parseInternalDate(imapString(value) ?? "");
    else if (key === "ENVELOPE") item.envelope = parseEnvelope(value);
    else if (key.startsWith("BODY[")) {
      if (value !== null && !Buffer.isBuffer(value) && typeof value !== "string") throw new ImapProtocolError("The mail server sent an invalid message body.");
      item.body = Buffer.isBuffer(value) ? value : Buffer.from(value ?? "", "utf8");
    }
  }
  if (!Number.isSafeInteger(item.uid) || item.uid <= 0) throw new ImapProtocolError("The mail server sent a message without a valid UID.");
  if (!Number.isSafeInteger(item.size) || item.size < 0) item.size = 0;
  if (!Number.isFinite(item.internalDate)) item.internalDate = 0;
  return item;
}
