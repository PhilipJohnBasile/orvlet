# Model request retries (row 2385)

A failed model request with a temporary error is retried with bounded exponential backoff (up to 10 retries, 2 s base, 60 s cap, jitter) and the transcript shows the retry status (`apps/orvlet-cli/packages/adapters/src/model/retry-policy.ts`, `specs/compaction-retry-indicator.md` for the status line).

## Settings switch

Settings → General → **Retry failed model requests** (default on). Off stores `modelRequestRetriesDisabled: true`. When the Host starts an agent it passes `ORVLET_MODEL_RETRY_MAX_RETRIES=0` (`packages/services/src/node.ts`, `resolveSpawnEnv`), so the agent makes one attempt and shows the failure at once. The setting is read at spawn, so it applies to agents started afterwards. An unusable stored value reads as retries on.
