import { z } from "zod";

// The reason Account State Send, it must be shared with a strict agreement, to avoid the entire instant photo being rejected.
// credential-failed Proof of obtaining/The exam failed, cannot be confirmed OAuth has failed.
export const accountProviderUnavailableReasonSchema = z.enum([
  "not-authenticated",
  "not-connected",
  "credential-failed",
  "not-entitled",
]);
export type AccountProviderUnavailableReason = z.infer<
  typeof accountProviderUnavailableReasonSchema
>;
