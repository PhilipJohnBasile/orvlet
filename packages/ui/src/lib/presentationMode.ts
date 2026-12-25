// Presentation mode (specs/app-ui-refresh-2026-10.md §1, ledger row 1903): hides email addresses,
// organization names and the home-folder path from the interface for screen sharing or recording.
// Display only: stored values, messages to the model and exports are never rewritten.
import { useCallback, useSyncExternalStore } from "react";

export const REDACTED_EMAIL = "hidden@email";
export const REDACTED_ORGANIZATION = "Organization hidden";

export interface IdentityDetails {
  /** Home directories of the hosts shown in the window (the local host, a remote host). */
  homeDirs?: readonly string[];
  /** Extra addresses to hide even when they are not written like an email. */
  emails?: readonly string[];
  /** Organization names to hide wherever they appear. */
  organizations?: readonly string[];
}

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/gu;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function normalizeDir(path: string): string {
  return path.replace(/\\/gu, "/").replace(/\/+$/u, "");
}

/** A path under the home directory shows as `~/…`; the home directory itself shows as `~`. */
export function redactHomePath(text: string, homeDirs: readonly string[]): string {
  let result = text;
  for (const home of homeDirs) {
    const normalized = normalizeDir(home);
    if (!normalized) continue;
    const pattern = new RegExp(`${escapeRegExp(normalized).replace(/\//gu, "[\\\\/]")}(?=[\\\\/]|$|[^\\w.-])`, "gu");
    result = result.replace(pattern, "~");
  }
  return result;
}

/** The only redaction rule: email addresses, organization names and the home-folder path. */
export function redactIdentityText(text: string, details: IdentityDetails = {}): string {
  if (!text) return text;
  let result = text;
  // Longest first so an address that contains an organization name is replaced as a whole.
  const emails = [...(details.emails ?? [])].filter(Boolean).sort((a, b) => b.length - a.length);
  for (const email of emails) result = result.split(email).join(REDACTED_EMAIL);
  result = result.replace(EMAIL_PATTERN, REDACTED_EMAIL);
  const organizations = [...(details.organizations ?? [])]
    .map((name) => name.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  for (const name of organizations) {
    result = result.replace(new RegExp(escapeRegExp(name), "giu"), REDACTED_ORGANIZATION);
  }
  return redactHomePath(result, details.homeDirs ?? []);
}

let presentationActive = false;
const listeners = new Set<() => void>();

export function isPresentationModeActive(): boolean {
  return presentationActive;
}

export function setPresentationMode(active: boolean): void {
  if (presentationActive === active) return;
  presentationActive = active;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePresentationMode(): boolean {
  return useSyncExternalStore(subscribe, isPresentationModeActive, isPresentationModeActive);
}

/** Returns the text unchanged outside presentation mode. */
export function usePresentationRedactor(): (text: string, details?: IdentityDetails) => string {
  const active = usePresentationMode();
  return useCallback(
    (text: string, details?: IdentityDetails) => (active ? redactIdentityText(text, details) : text),
    [active],
  );
}
