// Exact delivery observations at the existing innermost provider transport boundary.
import type { ModelInvocationContext } from "@orvlet/contracts";
import type { ContextDocumentManifest, ContextDocumentReceipt } from "@orvlet/shared/last-model-request";

const MAX_DOCUMENTS = 256;
const MAX_MATCH_CHARS = 1024 * 1024;

/** Only model input text can prove delivery; schema descriptions and parameters cannot. */
function inputText(body: unknown): string[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  const request = body as Record<string, unknown>;
  const strings: string[] = [];
  function content(value: unknown): void {
    if (typeof value === "string") { strings.push(value); return; }
    if (Array.isArray(value)) { for (const item of value) content(item); return; }
    if (!value || typeof value !== "object") return;
    const block = value as Record<string, unknown>;
    if (typeof block.type === "string" && !["text", "input_text", "output_text", "message", "tool_result", "function_call_output"].includes(block.type)) return;
    if (typeof block.text === "string") strings.push(block.text);
    if (block.content !== undefined) content(block.content);
    if (block.type === "function_call_output") content(block.output);
  }
  for (const field of ["messages", "input", "system", "prompt", "instructions"]) content(request[field]);
  return strings;
}

/** Matching material never appears in the returned record. Old receipts are content-free. */
export function captureDocumentDelivery(
  candidates: ModelInvocationContext["contextDocuments"],
  rawBody: unknown,
  previous: ContextDocumentManifest | undefined,
  redact: (text: string) => string,
): ContextDocumentManifest | undefined {
  if (!candidates) return undefined;
  let body: unknown;
  try {
    const text = typeof rawBody === "string" ? rawBody : rawBody instanceof Uint8Array ? Buffer.from(rawBody).toString("utf8") : undefined;
    body = text === undefined || text.length > 4 * 1024 * 1024 ? undefined : JSON.parse(text);
  } catch { body = undefined; }
  const text = inputText(body);
  const entries: ContextDocumentReceipt[] = [];
  const currentPaths = new Set<string>();
  let omitted = candidates.omitted + Math.max(0, candidates.entries.length - MAX_DOCUMENTS);
  let examinedChars = 0;
  for (const candidate of candidates.entries.slice(0, MAX_DOCUMENTS)) {
    const { matchText, ...metadata } = candidate;
    currentPaths.add(redact(candidate.sourcePath));
    const matched = candidate.state === "selected" && Boolean(matchText) &&
      examinedChars + matchText!.length <= MAX_MATCH_CHARS && text.some((part) => part.includes(matchText!));
    examinedChars += matchText?.length ?? 0;
    const earlier = previous?.entries.find((entry) => entry.sourcePath === redact(candidate.sourcePath));
    const historical = candidate.state === "configured" && (earlier?.state === "included" || earlier?.state === "historical");
    entries.push({
      ...metadata,
      ...(historical && earlier?.sliceRevision && !metadata.sliceRevision ? { sliceRevision: earlier.sliceRevision } : {}),
      sourcePath: redact(metadata.sourcePath).slice(0, 4096),
      activationReason: redact(metadata.activationReason).slice(0, 1024),
      state: matched ? "included" : historical ? "historical" : metadata.state,
      reason: matched ? "Exact loaded text matched model input in this physical provider request." : historical ? "Previously included; absent from this request after context removal or compaction." : metadata.state === "selected" ? "Loaded slice was selected, but exact delivery could not be verified in this physical request." : redact(metadata.reason).slice(0, 1024),
    });
  }
  for (const old of previous?.entries ?? []) {
    if (currentPaths.has(old.sourcePath)) continue;
    if (entries.length >= MAX_DOCUMENTS) { omitted++; continue; }
    entries.push({ ...old, state: "historical", reason: "Observed in an earlier request; this document is absent from the current context." });
  }
  return { entries, omitted };
}
