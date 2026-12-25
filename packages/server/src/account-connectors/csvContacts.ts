// RFC 4180 CSV for CardDAV contact import/export (specs/carddav-contacts.md, "Parsing rules").
// Quoted commas, doubled quotes, quoted line breaks and UTF-8 are handled; every cell stays a
// literal string. A cell that looks like a spreadsheet formula is never evaluated and is guarded
// again on export, so opening an exported file cannot run it.
import { CONTACT_LIMITS, type ContactSummary, type ContactValue } from "@orvlet/shared/account-connectors";
import { accountError } from "./accountErrors.js";
import { deterministicUid } from "./vcard.js";

export interface CsvContact {
  contact: ContactSummary;
  note?: string;
}

export interface CsvParseResult {
  contacts: CsvContact[];
  warnings: string[];
}

export class CsvFormatError extends Error {}

function normalizeLines(text: string): string {
  return text.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
}

/** One RFC 4180 record set; quoted fields may contain commas and line breaks. */
export function parseCsvRecords(text: string): string[][] {
  const input = normalizeLines(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let rowStarted = false;
  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    if (row.length > 0 || rowStarted) rows.push(row);
    row = [];
    rowStarted = false;
  };
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index]!;
    if (quoted) {
      if (character === '"') {
        if (input[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += character;
      }
      continue;
    }
    if (character === '"' && field.length === 0) {
      quoted = true;
      rowStarted = true;
    } else if (character === ",") {
      pushField();
      rowStarted = true;
    } else if (character === "\n") {
      pushField();
      pushRow();
    } else {
      field += character;
      rowStarted = true;
    }
  }
  if (quoted) throw new CsvFormatError("The CSV has a quoted cell that never ends.");
  if (field.length > 0 || row.length > 0) {
    pushField();
    pushRow();
  }
  return rows;
}

const HEADER_ALIASES: Readonly<Record<string, string[]>> = {
  name: ["name", "fn", "formatted name", "display name", "full name"],
  given: ["given name", "first name", "firstname", "given"],
  family: ["family name", "last name", "lastname", "surname", "family"],
  organization: ["organization", "organisation", "org", "company"],
  title: ["title", "job title", "position"],
  email: ["email", "emails", "e-mail", "email address", "e-mail address"],
  phone: ["phone", "phones", "tel", "telephone", "phone number", "mobile", "mobile phone"],
  note: ["note", "notes", "comment"],
  uid: ["uid", "id"],
};

function headerMap(header: string[]): { columns: Map<string, number>; unknown: string[] } {
  const columns = new Map<string, number>();
  const unknown: string[] = [];
  header.forEach((raw, index) => {
    const value = raw.trim().toLocaleLowerCase("en-US");
    const field = Object.entries(HEADER_ALIASES).find(([, aliases]) => aliases.includes(value))?.[0];
    if (field && !columns.has(field)) columns.set(field, index);
    else if (value) unknown.push(raw.trim().slice(0, 80));
  });
  return { columns, unknown };
}

/** Reverses only Orvlet's own export guard; the value stays a literal string either way. */
function unguard(value: string): string {
  return /^'[=+\-@\t\r]/u.test(value) ? value.slice(1) : value;
}

function cell(row: string[], columns: Map<string, number>, field: string): string {
  const index = columns.get(field);
  return index === undefined ? "" : unguard(row[index] ?? "");
}

function valuesFromCell(value: string, max: number): string[] {
  const values: string[] = [];
  const seen = new Set<string>();
  for (const part of value.split(";")) {
    const text = part.replace(/[\r\n]+/gu, " ").trim();
    if (!text) continue;
    if (text.length > CONTACT_LIMITS.valueChars || /[\u0000-\u001f\u007f]/u.test(text))
      throw new CsvFormatError("A contact value is too long or contains control characters.");
    const key = text.toLocaleLowerCase("en-US");
    if (seen.has(key)) continue;
    seen.add(key);
    values.push(text);
    if (values.length > max) throw new CsvFormatError("A contact has too many values.");
  }
  return values;
}

function contactValues(values: string[]): ContactValue[] {
  return values.map((value) => ({ value }));
}

/** Parses a contact CSV; refuses the whole file when a row cannot become a contact. */
export function parseContactCsv(text: string): CsvParseResult {
  const rows = parseCsvRecords(text);
  const headerRow = rows.find((row) => row.some((value) => value.trim().length > 0));
  if (!headerRow) throw new CsvFormatError("The CSV is empty.");
  const { columns, unknown } = headerMap(headerRow);
  if (!columns.has("name") && !columns.has("given") && !columns.has("email") && !columns.has("phone")) {
    throw new CsvFormatError("The CSV has no name, email or phone column.");
  }
  const warnings = unknown.length > 0 ? [`Ignored ${unknown.length} column(s): ${unknown.slice(0, 8).join(", ")}${unknown.length > 8 ? ", …" : ""}.`] : [];
  const contacts: CsvContact[] = [];
  const uids = new Set<string>();
  const dataRows = rows.slice(rows.indexOf(headerRow) + 1);
  for (let index = 0; index < dataRows.length; index += 1) {
    const row = dataRows[index]!;
    if (!row.some((value) => value.trim().length > 0)) continue;
    const rowNumber = index + 2;
    if (contacts.length >= CONTACT_LIMITS.importContactsMax) {
      throw new CsvFormatError(`The CSV has more than ${CONTACT_LIMITS.importContactsMax} contacts.`);
    }
    const given = cell(row, columns, "given").trim();
    const family = cell(row, columns, "family").trim();
    const explicitName = cell(row, columns, "name").trim();
    const emails = contactValues(valuesFromCell(cell(row, columns, "email"), CONTACT_LIMITS.emails));
    const phones = contactValues(valuesFromCell(cell(row, columns, "phone"), CONTACT_LIMITS.phones));
    const name = (explicitName || [given, family].filter(Boolean).join(" ") || emails[0]?.value || phones[0]?.value || "").trim();
    if (!name) throw new CsvFormatError(`Row ${rowNumber} has no name, email address or phone number.`);
    if (name.length > CONTACT_LIMITS.nameChars) throw new CsvFormatError(`Row ${rowNumber} has a name longer than ${CONTACT_LIMITS.nameChars} characters.`);

    const organization = cell(row, columns, "organization").replace(/[\r\n]+/gu, " ").trim() || undefined;
    const title = cell(row, columns, "title").replace(/[\r\n]+/gu, " ").trim() || undefined;
    const note = cell(row, columns, "note") || undefined;
    const explicitUid = cell(row, columns, "uid").replace(/[\r\n]+/gu, " ").trim();
    if ((organization?.length ?? 0) > CONTACT_LIMITS.organizationChars || (title?.length ?? 0) > CONTACT_LIMITS.titleChars ||
      (note?.length ?? 0) > CONTACT_LIMITS.noteChars || explicitUid.length > 500)
      throw new CsvFormatError(`Row ${rowNumber} has a field longer than the contact limit.`);
    const contact: ContactSummary = {
      id: "",
      uid: explicitUid || deterministicUid({ name, organization, emails, phones }),
      etag: "",
      name,
      ...(organization ? { organization } : {}),
      ...(title ? { title } : {}),
      emails,
      phones,
    };
    if (uids.has(contact.uid)) throw new CsvFormatError(`Rows ${rowNumber - 1} and ${rowNumber} use the same UID.`);
    uids.add(contact.uid);
    contacts.push({ contact, ...(note ? { note } : {}) });
  }
  if (contacts.length === 0) throw new CsvFormatError("The CSV has no contact rows.");
  return { contacts, warnings };
}

/** RFC 4180 cell, with a guard against a spreadsheet treating the value as a formula. */
export function csvCell(value: string): string {
  const guarded = /^[=+\-@\t\r]/u.test(value) ? `'${value}` : value;
  return /[",\r\n]/u.test(guarded) ? `"${guarded.replace(/"/gu, '""')}"` : guarded;
}

/** Exports contacts as RFC 4180 CSV (CRLF, UTF-8). Multiple values are semicolon-separated. */
export function serializeContactCsv(contacts: Array<{ contact: ContactSummary; note?: string }>): string {
  const header = ["Name", "Organization", "Title", "Email", "Phone", "Note", "UID"];
  const rows = contacts.map(({ contact, note }) => [
    contact.name,
    contact.organization ?? "",
    contact.title ?? "",
    contact.emails.map((email) => email.value).join(";"),
    contact.phones.map((phone) => phone.value).join(";"),
    note ?? "",
    contact.uid,
  ]);
  const lines = [header, ...rows].map((row) => row.map(csvCell).join(","));
  const text = `${lines.join("\r\n")}\r\n`;
  if (Buffer.byteLength(text, "utf8") > CONTACT_LIMITS.exportBytes) {
    throw accountError("resource", "The exported contacts would be larger than 8 MiB; export a smaller address book.");
  }
  return text;
}
