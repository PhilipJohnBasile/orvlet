/**
 * Example usage of `provider-builtin-tool-compat`: feed SSE frames through the rewriter and flush
 * any buffered frames when the stream closes.
 */
import { ProviderBuiltinToolStreamRewriter, type SseFrame } from "./contract.js";

export function exampleRewriteFrames(
  frames: ReadonlyArray<{ frame: SseFrame; parsed: Record<string, unknown> | undefined }>,
): SseFrame[] {
  const rewriter = new ProviderBuiltinToolStreamRewriter();
  const output: SseFrame[] = [];
  for (const { frame, parsed } of frames) output.push(...rewriter.push(frame, parsed));
  output.push(...rewriter.finish());
  return output;
}
