// vCard parsing and writing for CardDAV contacts (specs/carddav-contacts.md, "Parsing rules"):
// RFC 6350 vCard 4.0 output with vCard 3.0 input accepted. Lines are unfolded before parsing,
// UTF-8 is preserved, values are escaped rather than interpreted, and every file-derived value is
// data only. No URL, note, formula or value is executed or turned into a request.
import { createHash } from "node:crypto";
import {
  CONTACT_LIMITS,
  type ContactSummary,
  type ContactValue,
} from "@orvlet/shared/account-connectors";
import { accountError } from "./accountErrors.js";

export class ContactFormatError extends Error {}

/** One parsed card with the raw bytes the service returned, so unknown properties survive an update. */
export interface ParsedContact {
  contact: ContactSummary;
  raw: string;
  note?: string;
  familyName?: string;
  givenName?: string;
}

interface ContentLine {
  name: string;
  params: Map<string, string[]>;
  value: string;
  raw: string;
}

const MANAGED = new Set(["FN", "N", "ORG", "TITLE", "EMAIL", "TEL", "NOTE", "REV"]);

/** Unfolds RFC 6350 lines: CRLF (or LF) followed by one space/tab continues the previous line. */
export function unfoldVCard(text: string): string[] {
  const normalized = text.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
  const physical = normalized.split("\n");
  const logical: string[] = [];
  for (const line of physical) {
    if (line.startsWith(" ") || line.startsWith("\t")) {
      if (logical.length === 0) throw new ContactFormatError("The vCard begins with a continuation line.");
      logical[logical.length - 1] += line.slice(1);
    } else {
      logical.push(line);
    }
  }
  return logical;
}

/** Splits a content line at its first colon outside a quoted parameter value. */
function splitContentLine(line: string): { head: string; value: string } | null {
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (character === '"') quoted = !quoted;
    else if (character === ":" && !quoted) return { head: line.slice(0, index), value: line.slice(index + 1) };
  }
  return null;
}

function splitOutsideQuotes(value: string, separator: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (character === '"') {
      quoted = !quoted;
      current += character;
    } else if (character === separator && !quoted) {
      parts.push(current);
      current = "";
    } else {
      current += character;
    }
  }
  parts.push(current);
  return parts;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1);
  return trimmed;
}

function parseContentLine(line: string): ContentLine | null {
  const split = splitContentLine(line);
  if (!split) return null;
  const segments = splitOutsideQuotes(split.head, ";");
  const rawName = segments.shift()?.trim() ?? "";
  const name = rawName.slice(rawName.lastIndexOf(".") + 1).toUpperCase();
  if (!/^[A-Z0-9-]+$/u.test(name)) return null;
  const params = new Map<string, string[]>();
  for (const segment of segments) {
    const equals = segment.indexOf("=");
    if (equals <= 0) continue;
    const key = segment.slice(0, equals).trim().toUpperCase();
    const values = splitOutsideQuotes(segment.slice(equals + 1), ",").map(unquote).filter(Boolean);
    if (key) params.set(key, [...(params.get(key) ?? []), ...values]);
  }
  return { name, params, value: split.value, raw: line };
}

/** RFC 6350 TEXT escaping: backslash, comma, semicolon and newline. */
export function decodeVCardText(value: string): string {
  let decoded = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (character !== "\\" || index + 1 >= value.length) {
      decoded += character;
      continue;
    }
    const next = value[index + 1]!;
    index += 1;
    if (next === "n" || next === "N") decoded += "\n";
    else if (next === "\\" || next === "," || next === ";") decoded += next;
    else decoded += next;
  }
  return decoded;
}

export function escapeVCardText(value: string): string {
  return value
    .replace(/\\/gu, "\\\\")
    .replace(/\n/gu, "\\n")
    .replace(/,/gu, "\\,")
    .replace(/;/gu, "\\;");
}

function splitEscaped(value: string, separator: string): string[] {
  const parts: string[] = [];
  let current = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (character === "\\" && index + 1 < value.length) {
      current += character + value[index + 1]!;
      index += 1;
    } else if (character === separator) {
      parts.push(current);
      current = "";
    } else {
      current += character;
    }
  }
  parts.push(current);
  return parts;
}

const singleLine = (value: string) => value.replace(/[\r\n]+/gu, " ").trim();

function typeOf(line: ContentLine): string | undefined {
  const types = (line.params.get("TYPE") ?? [])
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value && !/^(?:pref|internet|voice)$/iu.test(value));
  if (types.length === 0) return undefined;
  return types.join(",").slice(0, 80);
}

function pushValue(target: ContactValue[], value: string, type: string | undefined, seen: Set<string>) {
  const text = singleLine(value);
  if (!text || !/^[\P{Cc}]+$/u.test(text)) return;
  const key = `${text.toLocaleLowerCase("en-US")}\u0000${type ?? ""}`;
  if (seen.has(key)) return;
  seen.add(key);
  target.push({ value: text.slice(0, CONTACT_LIMITS.valueChars), ...(type ? { type } : {}) });
}

/** A deterministic UID for a card or CSV row that has none, so the same file imports idempotently. */
export function deterministicUid(contact: Pick<ContactSummary, "name" | "organization" | "emails" | "phones">): string {
  const normalized = [
    contact.name.toLocaleLowerCase("en-US"),
    (contact.organization ?? "").toLocaleLowerCase("en-US"),
    contact.emails.map((email) => email.value.toLocaleLowerCase("en-US")).sort().join(","),
    contact.phones.map((phone) => phone.value.replace(/[^\d+]/gu, "")).sort().join(","),
  ].join("\u0000");
  const hex = createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 32);
  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function composedName(fn: string, familyName: string | undefined, givenName: string | undefined): string {
  if (fn.trim()) return fn.trim();
  const given = (givenName ?? "").trim();
  const family = (familyName ?? "").trim();
  return [given, family].filter(Boolean).join(" ").trim();
}

/** Parses one raw card; throws ContactFormatError with a user-facing sentence. */
export function parseVCard(raw: string, cardNumber = 1): ParsedContact {
  const lines = unfoldVCard(raw);
  const content = lines.map(parseContentLine).filter((line): line is ContentLine => line !== null);
  const byName = new Map<string, ContentLine[]>();
  for (const line of content) byName.set(line.name, [...(byName.get(line.name) ?? []), line]);
  const first = (name: string) => byName.get(name)?.[0];

  let familyName: string | undefined;
  let givenName: string | undefined;
  const n = first("N");
  if (n) {
    const components = splitEscaped(n.value, ";").map((component) => singleLine(decodeVCardText(component)));
    familyName = components[0] || undefined;
    givenName = components[1] || undefined;
  }
  const name = composedName(first("FN") ? decodeVCardText(first("FN")!.value) : "", familyName, givenName);
  if (!name) throw new ContactFormatError(`Card ${cardNumber} has no name (FN or N).`);
  if (name.length > CONTACT_LIMITS.nameChars) throw new ContactFormatError(`Card ${cardNumber} has a name longer than ${CONTACT_LIMITS.nameChars} characters.`);

  const organizationLine = first("ORG");
  const organization = organizationLine
    ? singleLine(splitEscaped(organizationLine.value, ";").map((part) => decodeVCardText(part)).filter(Boolean).join(", ")) || undefined
    : undefined;
  const titleLine = first("TITLE");
  const title = titleLine ? singleLine(decodeVCardText(titleLine.value)) || undefined : undefined;
  const noteLine = first("NOTE");
  const note = noteLine ? decodeVCardText(noteLine.value).slice(0, CONTACT_LIMITS.noteChars) || undefined : undefined;
  const uidLine = first("UID");
  const uid = uidLine ? singleLine(decodeVCardText(uidLine.value)).slice(0, 500) : "";

  const emails: ContactValue[] = [];
  const phones: ContactValue[] = [];
  const emailSeen = new Set<string>();
  const phoneSeen = new Set<string>();
  for (const line of byName.get("EMAIL") ?? []) pushValue(emails, decodeVCardText(line.value), typeOf(line), emailSeen);
  for (const line of byName.get("TEL") ?? []) pushValue(phones, decodeVCardText(line.value), typeOf(line), phoneSeen);
  if (emails.length > CONTACT_LIMITS.emails) throw new ContactFormatError(`Card ${cardNumber} has more than ${CONTACT_LIMITS.emails} email addresses.`);
  if (phones.length > CONTACT_LIMITS.phones) throw new ContactFormatError(`Card ${cardNumber} has more than ${CONTACT_LIMITS.phones} phone numbers.`);


  const contact: ContactSummary = {
    id: "",
    uid: uid || deterministicUid({ name, organization, emails, phones }),
    etag: "",
    name,
    ...(organization ? { organization: organization.slice(0, CONTACT_LIMITS.organizationChars) } : {}),
    ...(title ? { title: title.slice(0, CONTACT_LIMITS.titleChars) } : {}),
    emails,
    phones,
  };
  return { contact, raw, ...(note ? { note } : {}), ...(familyName ? { familyName } : {}), ...(givenName ? { givenName } : {}) };
}

/** Splits a VCF file into cards, refusing a file that is not made of complete BEGIN/END:VCARD blocks. */
export function parseVCardFile(text: string): ParsedContact[] {
  const logical = unfoldVCard(text);
  const cards: ParsedContact[] = [];
  let current: string[] | null = null;
  let cardNumber = 0;
  for (const line of logical) {
    const upper = line.trim().toUpperCase();
    if (upper === "BEGIN:VCARD") {
      if (current) throw new ContactFormatError(`Card ${cardNumber + 1} begins before the previous card ended.`);
      cardNumber += 1;
      current = [line];
      continue;
    }
    if (upper === "END:VCARD") {
      if (!current) throw new ContactFormatError("A card ends without BEGIN:VCARD.");
      current.push(line);
      cards.push(parseVCard(current.join("\r\n"), cardNumber));
      current = null;
      continue;
    }
    if (!current) {
      if (line.trim()) throw new ContactFormatError("The file contains text outside BEGIN:VCARD and END:VCARD.");
      continue;
    }
    current.push(line);
  }
  if (current) throw new ContactFormatError(`Card ${cardNumber} has no END:VCARD.`);
  if (cards.length === 0) throw new ContactFormatError("The file contains no vCard.");
  if (cards.length > CONTACT_LIMITS.importContactsMax) throw new ContactFormatError(`The file has more than ${CONTACT_LIMITS.importContactsMax} contacts.`);
  const uids = new Set<string>();
  for (const card of cards) {
    if (uids.has(card.contact.uid)) throw new ContactFormatError(`Two cards use the same UID (${card.contact.uid}).`);
    uids.add(card.contact.uid);
  }
  return cards;
}

function foldVCardLine(line: string): string {
  const output: string[] = [];
  let current = "";
  let bytes = 0;
  for (const character of line) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > 75 && current.length > 0) {
      output.push(current);
      current = ` ${character}`;
      bytes = 1 + size;
    } else {
      current += character;
      bytes += size;
    }
  }
  output.push(current);
  return output.join("\r\n");
}

function nameComponents(name: string): { family: string; given: string } {
  const parts = name.trim().split(/\s+/u);
  if (parts.length <= 1) return { family: parts[0] ?? "", given: "" };
  return { family: parts.at(-1)!, given: parts.slice(0, -1).join(" ") };
}

function contentTypeValue(contact: ContactValue): string {
  const type = contact.type?.replace(/[^A-Za-z0-9-]/gu, "").slice(0, 40);
  return type ? `;TYPE=${type}` : "";
}

/** A complete vCard 4.0 card for a contact; `revision` is an ISO timestamp bounded to one line. */
export function serializeVCard(contact: ContactSummary, options: { revision?: string; familyName?: string; givenName?: string; note?: string } = {}): string {
  const derived = nameComponents(contact.name);
  const family = options.familyName ?? derived.family;
  const given = options.givenName ?? derived.given;
  const lines = [
    "BEGIN:VCARD",
    "VERSION:4.0",
    `UID:${escapeVCardText(contact.uid)}`,
    `FN:${escapeVCardText(contact.name)}`,
    `N:${escapeVCardText(family)};${escapeVCardText(given)};;;`,
  ];
  if (contact.organization) lines.push(`ORG:${escapeVCardText(contact.organization)}`);
  if (contact.title) lines.push(`TITLE:${escapeVCardText(contact.title)}`);
  for (const email of contact.emails) lines.push(`EMAIL${contentTypeValue(email)}:${escapeVCardText(email.value)}`);
  for (const phone of contact.phones) lines.push(`TEL${contentTypeValue(phone)}:${escapeVCardText(phone.value)}`);
  if (options.note) lines.push(`NOTE:${escapeVCardText(options.note.slice(0, CONTACT_LIMITS.noteChars))}`);
  lines.push(`REV:${escapeVCardText((options.revision ?? new Date().toISOString()).replace(/[\r\n]+/gu, " ").slice(0, 64))}`);
  lines.push("END:VCARD");
  return `${lines.map(foldVCardLine).join("\r\n")}\r\n`;
}

/** The existing resource's own UID, or undefined when it has none. */
export function vcardUidOf(raw: string): string | undefined {
  for (const line of unfoldVCard(raw)) {
    const parsed = parseContentLine(line);
    if (parsed?.name === "UID") return singleLine(decodeVCardText(parsed.value)) || undefined;
  }
  return undefined;
}

/**
 * Replaces only the fields Orvlet manages in an existing address object. UID, VERSION and every
 * unknown property stay exactly where they were; a new managed property is appended before END.
 */
export function updateVCardFields(existingRaw: string, contact: ContactSummary, revision: string, note?: string): string {
  const lines = unfoldVCard(existingRaw).filter((line) => line.trim() !== "");
  if (lines.length < 2) throw new ContactFormatError("The address object is not a complete vCard.");
  const uid = vcardUidOf(existingRaw);
  if (!uid) throw new ContactFormatError("The address object has no UID, so Orvlet will not overwrite it.");
  const updated: string[] = [];
  let end: string | undefined;
  for (const line of lines) {
    const parsed = parseContentLine(line);
    const upper = line.trim().toUpperCase();
    if (upper === "END:VCARD") {
      end = line;
      continue;
    }
    if (parsed && MANAGED.has(parsed.name)) continue;
    updated.push(line);
  }
  if (!end) throw new ContactFormatError("The address object has no END:VCARD.");
  const derived = nameComponents(contact.name);
  const managed = [
    `FN:${escapeVCardText(contact.name)}`,
    `N:${escapeVCardText(derived.family)};${escapeVCardText(derived.given)};;;`,
    ...(contact.organization ? [`ORG:${escapeVCardText(contact.organization)}`] : []),
    ...(contact.title ? [`TITLE:${escapeVCardText(contact.title)}`] : []),
    ...contact.emails.map((email) => `EMAIL${contentTypeValue(email)}:${escapeVCardText(email.value)}`),
    ...contact.phones.map((phone) => `TEL${contentTypeValue(phone)}:${escapeVCardText(phone.value)}`),
    ...(note ? [`NOTE:${escapeVCardText(note.slice(0, CONTACT_LIMITS.noteChars))}`] : []),
    `REV:${escapeVCardText(revision.replace(/[\r\n]+/gu, " ").slice(0, 64))}`,
  ];
  return `${[...updated, ...managed, end].map(foldVCardLine).join("\r\n")}\r\n`;
}

/** The imported/updated values as a bounded address object, validated before it is sent. */
export function validateVCardSize(text: string): void {
  if (Buffer.byteLength(text, "utf8") > CONTACT_LIMITS.addressObjectBytes) {
    throw accountError("resource", `The contact is larger than ${Math.round(CONTACT_LIMITS.addressObjectBytes / 1024)} KiB, so it was not written.`);
  }
}
