// ============================================================
// Reviewed-content contact quarantine (specs/scam-review.md, parity row 1523).
// Every link, e-mail address and phone number found in content the user asked Orvlet
// to review is quarantined for the task: no tool call whose input carries one of them
// runs without the user's Allow once, whatever rule or mode would have allowed it.
// Nothing the reviewed content asks for is ever done because it asked.
// ============================================================

export type QuarantinedContactKind = "url" | "email" | "phone";

export interface QuarantinedContact {
  kind: QuarantinedContactKind;
  /** The exact contact as it appeared in the reviewed content. */
  value: string;
  /** Lower-cased host of a URL contact; any use of the host counts as carrying the contact. */
  host?: string;
  /** Digits of a phone contact; matches with any common separators. */
  digits?: string;
}

const MAX_SESSIONS = 64;
const MAX_CONTACTS_PER_SESSION = 400;

const sessions = new Map<string, Map<string, QuarantinedContact>>();

function contactsFor(sessionId: string): Map<string, QuarantinedContact> {
  let contacts = sessions.get(sessionId);
  if (contacts) {
    sessions.delete(sessionId);
    sessions.set(sessionId, contacts);
    return contacts;
  }
  contacts = new Map();
  sessions.set(sessionId, contacts);
  while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string);
  return contacts;
}

function keyOf(contact: QuarantinedContact): string {
  return `${contact.kind}:${contact.kind === "phone" ? contact.digits : contact.value.toLowerCase()}`;
}

function hostOfUrl(raw: string): string {
  try {
    return new URL(raw.trim()).hostname.toLowerCase().replace(/\.$/u, "");
  } catch {
    return "";
  }
}

function digitsOf(value: string): string {
  return value.replace(/\D/gu, "");
}

/**
 * Quarantines the contacts found in reviewed content (links, e-mail addresses, phone
 * numbers, and the sender). Idempotent; also quarantines the URL's host.
 */
export function quarantineReviewedContacts(
  sessionId: string,
  contacts: Iterable<{ kind: QuarantinedContactKind; value: string }>,
): void {
  const store = contactsFor(sessionId);
  for (const contact of contacts) {
    const value = contact.value.trim();
    if (!value) continue;
    const entry: QuarantinedContact =
      contact.kind === "url"
        ? { kind: "url", value, ...(hostOfUrl(value) ? { host: hostOfUrl(value) } : {}) }
        : contact.kind === "email"
          ? { kind: "email", value: value.toLowerCase() }
          : { kind: "phone", value, digits: digitsOf(value) };
    if (contact.kind === "phone" && (entry.digits ?? "").length < 7) continue;
    if (store.size >= MAX_CONTACTS_PER_SESSION) break;
    store.set(keyOf(entry), entry);
  }
}

/** The quarantined contact this text carries, with its exact form from the reviewed content. */
export function quarantinedContactOf(sessionId: string, text: string): QuarantinedContact | undefined {
  const store = sessions.get(sessionId);
  if (!store || store.size === 0) return undefined;
  let haystack = text.toLowerCase();
  try {
    haystack = `${haystack}\n${decodeURIComponent(text).toLowerCase()}`;
  } catch {
    // Not percent-encoded; the raw text is the haystack.
  }
  for (const entry of store.values()) {
    if (entry.kind === "phone" && entry.digits) {
      const pattern = entry.digits.split("").join("[\\s().+-]*");
      if (new RegExp(pattern, "u").test(text)) return entry;
      continue;
    }
    const value = entry.value.toLowerCase();
    if (haystack.includes(value)) return entry;
    if (entry.host && haystack.includes(entry.host)) return entry;
  }
  return undefined;
}

/**
 * The user's Allow once of a WebFetch of this exact address lifts the quarantine for it
 * (and its host) in this task; nothing else does.
 */
export function liftQuarantineForUrl(sessionId: string, url: string): void {
  const store = sessions.get(sessionId);
  if (!store) return;
  const host = hostOfUrl(url);
  const value = url.trim().toLowerCase();
  for (const [key, entry] of store) {
    if (entry.kind !== "url") continue;
    if (entry.value.toLowerCase() === value || (host && entry.host === host)) store.delete(key);
  }
}

/** Whether this exact address (or its host) is quarantined in the task: it then has no provenance. */
export function isQuarantinedUrl(sessionId: string, url: string): boolean {
  const store = sessions.get(sessionId);
  if (!store || store.size === 0) return false;
  const host = hostOfUrl(url);
  const value = url.trim().toLowerCase();
  for (const entry of store.values()) {
    if (entry.kind !== "url") continue;
    if (entry.value.toLowerCase() === value || (host && entry.host === host)) return true;
  }
  return false;
}

/** Test and shutdown helper: the task's quarantined contacts. */
export function quarantinedContactsOf(sessionId: string): QuarantinedContact[] {
  return [...(sessions.get(sessionId)?.values() ?? [])];
}

/** Test and shutdown helper. */
export function forgetQuarantinedContacts(sessionId: string): void {
  sessions.delete(sessionId);
}
