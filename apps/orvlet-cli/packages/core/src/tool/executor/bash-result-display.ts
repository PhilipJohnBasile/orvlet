import { BashOutputSchema, type ToolResultDisplayPayload } from "@orvlet/contracts";

export function createBashResultDisplay(output: unknown): ToolResultDisplayPayload | undefined {
  const parsed = BashOutputSchema.safeParse(output);
  if (!parsed.success) return undefined;
  const result = parsed.data;
  if ((result.status === "backgrounded" && !result.fileObservations) || result.isImage || result.structuredContent?.length)
    return undefined;
  const outputPath = result.persistedOutputPath ?? result.rawOutputPath;
  const truncated = result.stdoutTruncated === true || result.stderrTruncated === true;
  if (!truncated && !outputPath && !result.fileObservations) return undefined;

  // Reason: the model envelope would be redundantly duplicated and hidden again in the Bash result facts; Desktop must be used
  // Standalone front-end header display; it must not parse the model document or mistake the file path for the protocol required to read as a ref.
  const text = [result.stdout, result.stderr].filter(Boolean).join("\n");
  const exceedsDisplayBudget = Buffer.byteLength(text, "utf8") > 150_000;
  const bounded = exceedsDisplayBudget
    ? new TextDecoder().decode(Buffer.from(text).subarray(0, 150_000), { stream: true })
    : text;
  return {
    kind: "bash_output",
    ...(result.fileObservations ? { fileObservations: result.fileObservations } : {}),
    output: bounded,
    truncated: truncated || exceedsDisplayBudget,
    ...(outputPath ? { outputPath } : {}),
  };
}
