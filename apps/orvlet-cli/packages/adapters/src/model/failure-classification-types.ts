import type { ModelErrorCode, ModelFailureReason, ModelRetryReason } from "@orvlet/contracts";

export interface ClassifiedModelFailure {
  code: ModelErrorCode;
  message: string;
  reason: ModelFailureReason;
  retryReason: ModelRetryReason;
  retryable: boolean;
  retryAfterMs?: number;
  statusCode?: number;
}
