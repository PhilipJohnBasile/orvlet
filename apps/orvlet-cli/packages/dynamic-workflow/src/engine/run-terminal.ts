// ============================================================
// The final structure of a run is clear
// ============================================================
// Removed document 400 from types.ts to pass the lint gate: `ProviderStop` error codes are clear and run-level stagnation is observable
// The incident types (RunStatus / RunStopReason / WorkflowErrorCode) still live in types.ts, only here
// "clearly" — they do not participate in the common type, and dismantling does not affect the poor consumer.

/**
 * `ProviderStop` structural details: notification and
 * GetWorkflowRun are selected based on it; there is no reverse parsing of a message. `reason` is a
 * `ModelFailureReason` value from contracts (`auth_failed` / `invalid_request` / `rate_limited` …); the package does not import
 * contracts, so it is a string; `kind` is the key to the strategy table (authentication / not configured / model unavailable / invalid request /
 * quota / usage) used when reading the text table instead of reason.
 */
export interface ProviderStopDetails {
  kind: "auth" | "not_configured" | "model_unavailable" | "invalid_request" | "quota" | "other";
  reason: string;
  providerId?: string;
  providerLabel?: string;
  modelId?: string;
  providerCode?: string;
  /** The subagent identifier (`refToString(instance)`) together with its name / the spawn stage (e.g. the bands). */
  subagent?: string;
  subagentName?: string;
  phase?: string;
  /** The provider's original text, by character (with a limit, by driver and truncation). */
  rawMessage?: string;
  /** Quota category: provider repair time (epoch ms). It is read-only. */
  resetAt?: number;
}

/**
 * runStable levels: driver watched by runStable continuously
 * `sinceMs` Milliseconds since the last successful model request, during which at least one retry was reported via
 * `record()`; core uses it to decide whether to notify within one run. `reason` is mostly the `ModelRetryReason`
 * value for these retries, as an open string; `cap` is the current provider bar cap.
 */
export interface RunStallInfo {
  sinceMs: number;
  reason?: string;
  cap?: number;
}
