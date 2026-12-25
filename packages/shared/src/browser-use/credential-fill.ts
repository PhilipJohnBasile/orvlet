import { z } from "zod";

/**
 * Renderer ↔ Main contract of the browser credential fill (specs/browser-credential-fill-v153-row1376.md).
 * The prompt and guard payloads carry no page content beyond the origin and a short field label;
 * only the submit request carries the user's value, on its own route straight to Main.
 */
export interface BrowserCredentialFillPromptPayload {
  requestId: string;
  tabId: string;
  origin: string;
  fieldLabel: string;
  expiresAt: number;
  /** The request ended without the user (timeout, navigation, tab closed); hide the prompt. */
  closed?: boolean;
}

export interface BrowserCredentialGuardPayload {
  tabId: string;
  requestId: string;
  origin: string;
  paused: boolean;
}

export const browserCredentialFillSubmitRequestSchema = z
  .object({
    requestId: z.string().min(1).max(256),
    value: z.string().min(1).max(4096).optional(),
    cancel: z.literal(true).optional(),
  })
  .strict()
  .refine((request) => (request.value === undefined) !== (request.cancel === undefined), {
    message: "Either a value or cancel",
  });
export type BrowserCredentialFillSubmitRequest = z.infer<typeof browserCredentialFillSubmitRequestSchema>;

export const browserCredentialAccessResumeRequestSchema = z
  .object({
    requestId: z.string().min(1).max(256),
    tabId: z.string().min(1).max(512),
    displayedOrigin: z.string().min(1).max(2048),
  })
  .strict();
export type BrowserCredentialAccessResumeRequest = z.infer<typeof browserCredentialAccessResumeRequestSchema>;

// ── Saved passwords (specs/browser-credential-fill-v153-row1376.md, "Saved passwords") ──

/** Where saved passwords come from; never a password or a path. */
export interface BrowserPasswordsSourceInfo {
  kind: "keychain" | "test-store" | "password-manager";
  label: string;
}

/** The user's grant: Orvlet may use this saved account on exactly this HTTPS origin. */
export interface BrowserPasswordGrant {
  origin: string;
  account: string;
  grantedAt: number;
  lastUsedAt?: number;
}

/** Saved accounts for a pending fill's origin (names only), and whether each is already allowed. */
export interface BrowserSavedAccounts {
  available: boolean;
  source?: BrowserPasswordsSourceInfo;
  accounts: { account: string; allowed: boolean }[];
}

export const browserCredentialSavedAccountsRequestSchema = z
  .object({ requestId: z.string().min(1).max(256) })
  .strict();

/**
 * Fill the pending request with a saved password. `allowSite` is the user's explicit grant for the
 * displayed origin; without an existing grant and without it, Main answers `needsGrant`.
 */
export const browserCredentialFillFromSavedRequestSchema = z
  .object({
    requestId: z.string().min(1).max(256),
    account: z.string().min(1).max(256),
    allowSite: z.boolean(),
  })
  .strict();
export type BrowserCredentialFillFromSavedRequest = z.infer<typeof browserCredentialFillFromSavedRequestSchema>;

export interface BrowserCredentialFillFromSavedResult {
  filled: boolean;
  needsGrant?: boolean;
  reason?: "not_found" | "denied" | "unavailable" | "page_changed";
}

/** Settings → Browser → Saved passwords. */
/** A password manager the user can turn on as a source of saved passwords (row 2596). */
export interface BrowserPasswordManagerState {
  id: "1password";
  label: string;
  /** Its command-line tool was found on this Mac. */
  available: boolean;
  enabled: boolean;
}

export interface BrowserPasswordsState {
  source: BrowserPasswordsSourceInfo | null;
  grants: BrowserPasswordGrant[];
  managers?: BrowserPasswordManagerState[];
}

export const browserPasswordManagerSetRequestSchema = z.object({ id: z.string().min(1).max(32), enabled: z.boolean() }).strict();
export type BrowserPasswordManagerSetRequest = z.infer<typeof browserPasswordManagerSetRequestSchema>;

export const browserPasswordGrantRevokeRequestSchema = z
  .object({ origin: z.string().min(1).max(2048).optional(), account: z.string().min(1).max(256).optional() })
  .strict()
  .refine((request) => request.account === undefined || request.origin !== undefined, { message: "An account needs its origin" });
export type BrowserPasswordGrantRevokeRequest = z.infer<typeof browserPasswordGrantRevokeRequestSchema>;
