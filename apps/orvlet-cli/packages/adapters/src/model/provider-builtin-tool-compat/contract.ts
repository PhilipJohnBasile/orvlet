/**
 * Public entrypoint for Anthropic provider built-in tool wire compatibility
 * (specs/custom-model-catalog.md). Invoked by `anthropic-stream-compat.ts` at the fetch boundary.
 */
export {
  PROVIDER_BUILTIN_TOOL_SERVER_NAME,
  ProviderBuiltinToolStreamRewriter,
  rewriteProviderBuiltinToolContent,
} from "./compat.js";
export type { SseFrame } from "./compat.js";
