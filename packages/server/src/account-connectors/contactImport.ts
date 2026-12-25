// Explicit VCF/CSV contact import and export for CardDAV accounts (specs/carddav-contacts.md,
// "Preview, then approve, then write"): the preview reads the address book and writes nothing;
// the apply is bound to that preview, runs once, sends at most one request per contact and never
// retries. UID-first matching keeps a repeated import idempotent, and a changed ETag is a conflict
// that leaves the remote contact untouched.
import { randomBytes } from "node:crypto";
import {
  CONTACT_LIMITS,
  type ContactExport,
  type ContactFormat,
  type ContactImportPreview,
  type ContactImportResult,
  type ContactImportSample,
  type ContactSummary,
} from "@orvlet/shared/account-connectors";
import { accountError, AccountConnectorError } from "./accountErrors.js";
import type { CardDavClient } from "./carddavClient.js";
import { parseContactCsv, serializeContactCsv } from "./csvContacts.js";
import {
  parseVCardFile,
  serializeVCard,
  updateVCardFields,
  validateVCardSize,
  type ParsedContact,
} from "./vcard.js";

export interface ContactImportItem {
  action: "create" | "update" | "unchanged";
  contact: ContactSummary;
  note?: string;
  href?: string;
  etag?: string;
  raw?: string;
}

export interface ContactImportPlan {
  preview: ContactImportPreview;
  items: ContactImportItem[];
}

function contentKey(contact: { name: string; organization?: string; title?: string; emails: Array<{ value: string }>; phones: Array<{ value: string }> }, note?: string): string {
  return JSON.stringify({
    name: contact.name.toLocaleLowerCase("en-US"),
    organization: (contact.organization ?? "").toLocaleLowerCase("en-US"),
    title: (contact.title ?? "").toLocaleLowerCase("en-US"),
    emails: contact.emails.map((email) => email.value.toLocaleLowerCase("en-US")).sort(),
    phones: contact.phones.map((phone) => phone.value.replace(/[^\d+]/gu, "")).sort(),
    note: (note ?? "").trim(),
  });
}

function nameEmailKey(contact: { name: string; emails: Array<{ value: string }> }): string | undefined {
  const email = contact.emails[0]?.value.toLocaleLowerCase("en-US");
  if (!email) return undefined;
  return `${contact.name.toLocaleLowerCase("en-US")}\u0000${email}`;
}

function uniqueBy<T>(items: T[], key: (item: T) => string | undefined): Map<string, T | null> {
  const map = new Map<string, T | null>();
  for (const item of items) {
    const value = key(item);
    if (!value) continue;
    if (map.has(value)) map.set(value, null);
    else map.set(value, item);
  }
  return map;
}

function sampleOf(item: ContactImportItem): ContactImportSample {
  return {
    name: item.contact.name.slice(0, CONTACT_LIMITS.nameChars),
    action: item.action,
    emails: item.contact.emails.map((email) => email.value).slice(0, 3),
  };
}

function ensureContentSize(content: string): void {
  if (Buffer.byteLength(content, "utf8") > CONTACT_LIMITS.importFileBytes) {
    throw accountError("resource", `The file is larger than ${Math.round(CONTACT_LIMITS.importFileBytes / 1_048_576)} MiB. Nothing was written.`);
  }
}

export async function planContactImport(options: {
  client: CardDavClient;
  format: ContactFormat;
  content: string;
  fileName?: string;
}): Promise<ContactImportPlan> {
  ensureContentSize(options.content);
  let imported: Array<{ contact: ParsedContact["contact"]; note?: string }>;
  let warnings: string[] = [];
  try {
    if (options.format === "vcf") {
      imported = parseVCardFile(options.content).map((card) => ({ contact: card.contact, ...(card.note ? { note: card.note } : {}) }));
    } else {
      const parsed = parseContactCsv(options.content);
      imported = parsed.contacts.map((row) => ({ contact: row.contact, ...(row.note ? { note: row.note } : {}) }));
      warnings = parsed.warnings;
    }
  } catch (error) {
    throw accountError("malformed", error instanceof Error ? error.message : "The contact file could not be read. Nothing was written.");
  }

  const existing = await options.client.listContacts();
  if (existing.skipped > 0) throw accountError("malformed", "The address book was incomplete; no import plan was created.");
  const byUid = uniqueBy(existing.contacts, (contact) => contact.contact.uid);
  const byContent = uniqueBy(existing.contacts, (contact) => contentKey(contact.contact, contact.note));
  const byNameEmail = uniqueBy(existing.contacts, (contact) => nameEmailKey(contact.contact));
  const claimed = new Set<string>();
  const items: ContactImportItem[] = [];

  for (const entry of imported) {
    const uidMatch = byUid.get(entry.contact.uid);
    if (uidMatch === null) throw accountError("conflict", "The server has duplicate contact UIDs; no import plan was created.");
    let target = uidMatch;
    if (!target) {
      const contentMatch = byContent.get(contentKey(entry.contact, entry.note));
      if (contentMatch !== undefined) target = contentMatch ?? undefined;
    }
    if (!target) target = byNameEmail.get(nameEmailKey(entry.contact) ?? "") ?? undefined;
    if (target) {
      if (claimed.has(target.href)) {
        throw accountError("resource", `Two imported contacts match the same existing contact (${target.contact.name}); nothing was written. Remove one from the file and import again.`);
      }
      claimed.add(target.href);
      const unchanged = contentKey(target.contact, target.note) === contentKey(entry.contact, entry.note);
      items.push({
        action: unchanged ? "unchanged" : "update",
        contact: entry.contact,
        ...(entry.note ? { note: entry.note } : {}),
        href: target.href,
        etag: target.etag,
        raw: target.raw,
      });
      continue;
    }
    const href = await options.client.resourceHrefFor(entry.contact.uid);
    if (claimed.has(href)) {
      throw accountError("resource", `Two imported contacts would use the same address (${entry.contact.uid}); nothing was written.`);
    }
    claimed.add(href);
    items.push({ action: "create", contact: entry.contact, ...(entry.note ? { note: entry.note } : {}), href });
  }

  const count = (action: ContactImportItem["action"]) => items.filter((item) => item.action === action).length;
  const preview: ContactImportPreview = {
    importId: `imp-${randomBytes(6).toString("hex")}`,
    format: options.format,
    addressBook: existing.addressBook.name,
    ...(options.fileName ? { fileName: options.fileName.slice(0, 260) } : {}),
    total: items.length,
    create: count("create"),
    update: count("update"),
    unchanged: count("unchanged"),
    samples: items.slice(0, CONTACT_LIMITS.previewSamples).map(sampleOf),
    warnings,
  };
  return { preview, items };
}

function messageFor(item: ContactImportItem, error: AccountConnectorError): string {
  return `${item.contact.name}: ${error.code === "conflict" ? "changed on the server, so it was not overwritten" : error.message}`.slice(0, 500);
}

export async function applyContactImport(options: {
  client: CardDavClient;
  items: ContactImportItem[];
  addressBook: string;
  now: () => number;
}): Promise<ContactImportResult> {
  let created = 0;
  let updated = 0;
  let unchanged = 0;
  let conflicts = 0;
  let failed = 0;
  let stopped = false;
  const messages: string[] = [];
  const revision = new Date(options.now()).toISOString();

  for (const item of options.items) {
    if (item.action === "unchanged") {
      unchanged += 1;
      continue;
    }
    try {
      if (item.action === "create") {
        if (!item.href) throw accountError("invalid", "The import has no address for a new contact.");
        const body = serializeVCard(item.contact, { revision, ...(item.note ? { note: item.note } : {}) });
        validateVCardSize(body);
        await options.client.createContact(item.href, body);
        created += 1;
      } else {
        if (!item.href || !item.etag || !item.raw) throw accountError("invalid", "The import has no server version for an update.");
        const body = updateVCardFields(item.raw, item.contact, revision, item.note);
        validateVCardSize(body);
        await options.client.updateContact(item.href, body, item.etag);
        updated += 1;
      }
    } catch (error) {
      if (!(error instanceof AccountConnectorError)) {
        failed += 1;
        stopped = true;
        messages.push(`${item.contact.name}: the import stopped because of an unexpected error.`);
        break;
      }
      if (error.code === "conflict" || error.code === "notFound") {
        conflicts += 1;
        if (messages.length < 20) messages.push(messageFor(item, error));
        continue;
      }
      failed += 1;
      stopped = true;
      if (messages.length < 20) messages.push(messageFor(item, error));
      break;
    }
  }

  return {
    operation: "contact_import",
    addressBook: options.addressBook,
    created,
    updated,
    unchanged,
    conflicts,
    failed,
    stopped,
    messages,
  };
}

export async function exportContacts(options: {
  client: CardDavClient;
  format: ContactFormat;
  now: () => number;
}): Promise<ContactExport> {
  const listed = await options.client.listContacts();
  if (listed.skipped > 0) throw accountError("malformed",
    `The address book export was incomplete: ${listed.skipped} contact objects were skipped. No export was created.`);
  const sorted = [...listed.contacts].sort((left, right) => left.contact.name.localeCompare(right.contact.name, "en", { sensitivity: "base" }));
  const date = new Date(options.now()).toISOString().slice(0, 10);
  const fileName = `contacts-${date}.${options.format === "vcf" ? "vcf" : "csv"}`;
  let content: string;
  if (options.format === "vcf") {
    content = sorted.map((item) => (item.raw.endsWith("\r\n") ? item.raw : `${item.raw.replace(/\r?\n/gu, "\r\n")}\r\n`)).join("");
    if (Buffer.byteLength(content, "utf8") > CONTACT_LIMITS.exportBytes) {
      throw accountError("resource", "The exported contacts would be larger than 8 MiB; export a smaller address book.");
    }
  } else {
    content = serializeContactCsv(sorted.map((item) => ({ contact: item.contact, ...(item.note ? { note: item.note } : {}) })));
  }
  return { format: options.format, fileName, content, contacts: sorted.length };
}


