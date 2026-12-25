import { ORVLET_MCP_BROWSER_SCREENSHOT_CONTENT_INDICES_META_KEY } from "@orvlet/contracts/mcp";
import type { NodeReplRunResult } from "@orvlet/core/repl";
import type { CallToolResult } from "@modelcontextprotocol/server";

type EmbeddedContentBlock = CallToolResult["content"][number];

interface EmbeddedMcpResult {
  content: EmbeddedContentBlock[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

function parseEmbeddedMcpResult(value: string): EmbeddedMcpResult | undefined {
  const trimmed = value.trim();
  const json = trimmed.startsWith("=>") ? trimmed.slice(2).trim() : trimmed;
  if (!json.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== "object") return undefined;
    const candidate = parsed as Record<string, unknown>;
    if (!Array.isArray(candidate.content)) return undefined;
    if (
      candidate.content.some(
        (block) => !block || typeof block !== "object" || typeof (block as { type?: unknown }).type !== "string",
      )
    ) {
      return undefined;
    }
    return {
      content: candidate.content as EmbeddedContentBlock[],
      ...(typeof candidate.isError === "boolean" ? { isError: candidate.isError } : {}),
      ...(candidate.structuredContent && typeof candidate.structuredContent === "object"
        ? { structuredContent: candidate.structuredContent as Record<string, unknown> }
        : {}),
      ...(candidate._meta && typeof candidate._meta === "object"
        ? { _meta: candidate._meta as Record<string, unknown> }
        : {}),
    };
  } catch {
    return undefined;
  }
}

export interface NodeReplExecutionResult extends NodeReplRunResult {
  /** Host-only collection; never sourced from JS results or response metadata. */
  trustedBrowserVerificationMetadata?: Record<string, unknown>;
}

export function toMcpRunResult(run: NodeReplExecutionResult): CallToolResult {
  const textParts: string[] = [];
  // SDK results are written by a dedicated sink; after that, run.result/console log analysis does not make a second copy.
  // Otherwise the model's `JSON.stringify` would turn image base64 into ordinary text.
  const structuredResults = run.structuredResults ?? [];
  const embedded =
    structuredResults.length === 0 && !run.error && run.result !== undefined
      ? parseEmbeddedMcpResult(run.result)
      : undefined;
  const responseMeta = { ...run.responseMeta };
  for (const structured of structuredResults) {
    if (structured._meta) Object.assign(responseMeta, structured._meta);
  }
  if (embedded?._meta) Object.assign(responseMeta, embedded._meta);
  // Overwrite reserved keys after every untrusted structured/embedded metadata merge.
  responseMeta["orvlet/browserVerifications"] = run.trustedBrowserVerificationMetadata?.["orvlet/browserVerifications"] ?? [];
  responseMeta["orvlet/browserVerificationOverflow"] = run.trustedBrowserVerificationMetadata?.["orvlet/browserVerificationOverflow"] === true;
  // to be key Decisions core If the original picture is dissolved, it is not allowed REPL Code passed
  // setResponseMeta Fake sources; only accept NodeReplSession According to the real screenshot payload The index created.
  delete responseMeta[ORVLET_MCP_BROWSER_SCREENSHOT_CONTENT_INDICES_META_KEY];
  // Some Anthropic-compatible gateways only read the image blocks at the start of
  // tool_result.content and drop every image after the first text block (tested: [image] and
  // [image,text] are visible; [text,image] and [text,image,text] are not). Putting images before text makes them reliably visible; the
  // Anthropic spec itself allows either order. Images therefore start at content[0] and are
  // contiguous, so an image index equals its content index with no +1 offset.
  const browserScreenshotContentIndices = run.browserScreenshotImageIndices;
  const structuredContent = structuredResults.flatMap(
    (structured) => structured.content as EmbeddedContentBlock[],
  );
  const structuredContentResult = [...structuredResults]
    .reverse()
    .find((structured) => structured.structuredContent !== undefined);
  const structuredIsError = structuredResults.some((structured) => structured.isError === true);
  if (run.error) {
    // node_repl If used message-only Hidden General MCP Failure, only consumption
    // Analysis links in the model result text cannot distinguish success and failure error.message,
    // Do not mix the error type, stack, or failure pre-logs, and let the general bridge based on isError Projects of stability.
    textParts.push(run.error.message);
  } else {
    if (run.logs) textParts.push(run.logs);
    if (structuredResults.length === 0 && run.result !== undefined && !embedded) {
      textParts.push(`=> ${run.result}`);
    }
  }

  const content = [
    ...(run.error
      ? []
      : structuredResults.length > 0
        ? structuredContent
        : (run.images ?? []).map((image) => ({
            type: "image" as const,
            data: image.base64,
            mimeType: image.mimeType,
          }))),
    ...(structuredResults.length > 0
      ? // Structured observation has been carried with screens; the model again emitImage At the same picture, only a copy of the structured results is retained.
        // Deduplication requires byte-identical payloads; different images are all kept.
        (run.images ?? [])
          .filter(
            (image) =>
              !structuredContent.some(
                (block) =>
                  block.type === "image" &&
                  (block as { data?: string }).data === image.base64,
              ),
          )
          .map((image) => ({
            type: "image" as const,
            data: image.base64,
            mimeType: image.mimeType,
          }))
      : []),
    ...(embedded?.content ?? []),
    ...(textParts.length > 0 ? [{ type: "text" as const, text: textParts.join("\n") }] : []),
  ];

  return {
    content: content.length > 0 ? content : [{ type: "text" as const, text: "(no output)" }],
    ...(run.error || embedded?.isError || structuredIsError ? { isError: true } : {}),
    ...(structuredContentResult?.structuredContent !== undefined
      ? { structuredContent: structuredContentResult.structuredContent }
      : embedded?.structuredContent !== undefined
        ? { structuredContent: embedded.structuredContent }
        : {}),
    ...(Object.keys(responseMeta).length > 0 ||
    (run.images?.length ?? 0) > 0 ||
    structuredContent.some((block) => block.type === "image")
      ? {
          _meta: {
            ...responseMeta,
            ...((run.images?.length ?? 0) > 0 || structuredContent.some((block) => block.type === "image")
              ? { "orvlet/nodeReplEmittedImage": true }
              : {}),
            ...(browserScreenshotContentIndices && browserScreenshotContentIndices.length > 0
              ? {
                  [ORVLET_MCP_BROWSER_SCREENSHOT_CONTENT_INDICES_META_KEY]:
                    browserScreenshotContentIndices,
                }
              : {}),
          },
        }
      : {}),
  };
}
