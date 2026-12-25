/**
 * Before/after comparison for media exports and copies (specs/media-content-credentials.md): a copy
 * that lost the original's credentials is reported as stripped, never silently.
 */
import type { MediaCredentialComparison, MediaCredentialReport } from "./types.js";

const hasEmbedded = (report: MediaCredentialReport): boolean => report.presence === "present";

export function compareMediaCredentials(before: MediaCredentialReport, after: MediaCredentialReport): MediaCredentialComparison {
  if (hasEmbedded(before) && !hasEmbedded(after)) {
    return {
      outcome: "stripped",
      detail: "The original has Content Credentials; this copy does not. They were removed.",
      before,
      after: {
        ...after,
        presence: "stripped",
        verification: "unknown",
        summary: "Stripped: the original had Content Credentials and this copy has none.",
      },
    };
  }
  if (!hasEmbedded(before) && !hasEmbedded(after)) {
    return { outcome: "none", detail: "Neither file has embedded Content Credentials, so there was nothing to preserve.", before, after };
  }
  if (!hasEmbedded(before)) {
    return { outcome: "added", detail: "This copy has Content Credentials that the original did not have.", before, after };
  }
  if (before.manifestFingerprint === after.manifestFingerprint) {
    return { outcome: "preserved", detail: "The copy carries the same Content Credentials as the original.", before, after };
  }
  return { outcome: "changed", detail: "The copy carries different Content Credentials from the original.", before, after };
}
