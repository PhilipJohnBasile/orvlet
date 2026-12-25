import { DEFAULT_BASH_TIMEOUT_POLICY } from "../bash-timeout-policy.js";
import { createBashProviderDescription } from "./bash-prompt.js";

export const MAX_INLINE_OUTPUT_BYTES = 30_000;
export const MAX_RUNTIME_PERSISTED_OUTPUT_BYTES = 5 * 1024 * 1024 * 1024;
export const BASH_PROVIDER_DESCRIPTION = createBashProviderDescription({
  defaultTimeoutMs: DEFAULT_BASH_TIMEOUT_POLICY.defaultTimeoutMs,
  maxTimeoutMs: DEFAULT_BASH_TIMEOUT_POLICY.maxTimeoutMs,
});
