/**
 * Report shapes for Content Credentials inspection and local verification
 * (specs/media-content-credentials.md). All text is English and never claims authorship or truth.
 */
import type { MediaCredentialFormat } from "./containers.js";

/** Where credentials stand for one file. `stripped` only comes from comparing with an original. */
export type MediaCredentialPresence = "present" | "absent" | "remote" | "stripped" | "unsupported-format";

/**
 * Local verification result. `not-run` until the user explicitly asks for verification. `valid`
 * means the signature and hash bindings check out against the embedded certificate; Orvlet ships
 * no trust list, so a valid result never says the signer is trusted.
 */
export type MediaCredentialVerification = "not-run" | "valid" | "invalid" | "unknown";

export type MediaCredentialCheckOutcome = "passed" | "failed" | "not-checked";

export interface MediaCredentialCheck {
  id: string;
  outcome: MediaCredentialCheckOutcome;
  detail: string;
}

export interface MediaCredentialSigner {
  subject: string;
  issuer: string;
  notBefore?: string;
  notAfter?: string;
  algorithm: string;
  certificateCount: number;
  selfIssued: boolean;
}

export interface MediaCredentialIngredient {
  title?: string;
  relationship?: string;
  manifestLabel?: string;
}

export interface MediaCredentialManifestSummary {
  label: string;
  title?: string;
  claimGenerator?: string;
  claimVersion: 1 | 2;
  assertions: string[];
  actions: string[];
  digitalSourceTypes: string[];
  ingredients: MediaCredentialIngredient[];
  signer?: MediaCredentialSigner;
  timestampPresent: boolean;
}

export interface MediaCredentialWatermarkCheck {
  name: string;
  status: "unavailable";
  detail: string;
}

export interface MediaCredentialReport {
  format: MediaCredentialFormat | "unsupported";
  formatName: string;
  presence: MediaCredentialPresence;
  verification: MediaCredentialVerification;
  /** One English sentence for badges and lists. */
  summary: string;
  manifestCount: number;
  activeManifest?: MediaCredentialManifestSummary;
  /** Opaque, non-cryptographic fingerprint of the embedded manifest store, for before/after comparison. */
  manifestFingerprint?: string;
  /** Unsigned XMP declarations; reported, never trusted. */
  declared: { digitalSourceType?: string; provenanceReference?: string };
  checks: MediaCredentialCheck[];
  trust: "not-evaluated";
  watermarks: MediaCredentialWatermarkCheck[];
  notices: string[];
  problems: string[];
}

export type MediaCredentialComparisonOutcome =
  | "preserved"
  | "stripped"
  | "changed"
  | "added"
  | "none";

export interface MediaCredentialComparison {
  outcome: MediaCredentialComparisonOutcome;
  detail: string;
  before: MediaCredentialReport;
  after: MediaCredentialReport;
}
