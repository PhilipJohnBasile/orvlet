/**
 * Last model request inspector (specs/request-inspector.md): the protocol shape shared by the agent
 * runtime (which answers `session/lastModelRequest`), the Host and the renderer.
 *
 * Pure: no file system or process access. The record is already redacted when it is produced.
 */
import { z } from "zod";
import { autoRoutingDecisionSchema } from "./auto-routing.js";
import { providerCacheControlsSchema } from "./provider-cache-controls.js";

export const LAST_MODEL_REQUEST_METHOD = "session/lastModelRequest";

export const lastModelRequestParamsSchema = z.strictObject({
  sessionId: z.string().min(1),
  /** A request of the session by the runner's request id (specs/status-bar.md). */
  requestId: z.string().min(1).max(256).optional(),
});
export type LastModelRequestParams = z.infer<typeof lastModelRequestParamsSchema>;

/** Canonical composer provenance; offsets refer to already-existing attachment text. */
export const contextDocumentSourceSpansSchema = z.array(z.object({
  sourcePath: z.string().min(1).max(4096),
  start: z.number().int().nonnegative(),
  length: z.number().int().nonnegative().max(100_000),
  loaded: z.boolean(),
})).max(256);
export type ContextDocumentSourceSpan = z.infer<typeof contextDocumentSourceSpansSchema>[number];

export const contextDocumentReceiptSchema = z.object({
  sourcePath: z.string().min(1).max(4096),
  activation: z.enum(["always", "glob", "onRequest", "manual", "nested", "mentioned"]),
  activationReason: z.string().max(1024),
  observedRevision: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  sliceRevision: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  state: z.enum(["configured", "selected", "included", "unavailable", "historical"]),
  reason: z.string().max(1024),
});
export type ContextDocumentReceipt = z.infer<typeof contextDocumentReceiptSchema>;

export const contextDocumentManifestSchema = z.object({
  entries: z.array(contextDocumentReceiptSchema).max(256),
  omitted: z.number().int().nonnegative(),
});
export type ContextDocumentManifest = z.infer<typeof contextDocumentManifestSchema>;

const requestControlFieldSchema = z.object({
  option: z.string().max(64),
  label: z.string().max(200),
  path: z.string().max(200),
  value: z.string().max(200),
});

/**
 * The request settings of one request, derived at the request options layer of that request
 * (specs/model-capability-lifecycle.md, "Applied and ignored settings").
 */
export const requestControlsReportSchema = z.object({
  /** The reasoning level the request used and the effort fields its body carries. */
  reasoningLevel: z.string().max(200).optional(),
  /** The level the user chose, when the model does not accept it and `reasoningLevel` is the nearest it does. */
  reasoningLevelRequested: z.string().max(200).optional(),
  /** How the model was asked to call tools: native, text (JSON in the reply) or off. */
  toolCalling: z.string().max(32).optional(),
  effort: z.array(z.object({ path: z.string().max(200), value: z.string().max(200) })).max(16),
  /** Options Orvlet wrote into the body. */
  applied: z.array(requestControlFieldSchema).max(32),
  /** Options whose field the model's own rules had already set; the model's value was sent. */
  kept: z.array(requestControlFieldSchema).max(32),
  /** Options whose condition was not met (no reasoning, no images). */
  skipped: z.array(z.object({ option: z.string().max(64), label: z.string().max(200), reason: z.string().max(500) })).max(32),
  /** Options that were not sent, with the reason. */
  notSent: z.array(z.object({ option: z.string().max(64), label: z.string().max(200), message: z.string().max(500) })).max(32),
  /**
   * Tools the body carries in a native or grammar form instead of a JSON function tool
   * (specs/model-capability-lifecycle.md "Tools on the wire"); absent when every tool is a function.
   */
  tools: z.array(z.object({ tool: z.string().max(200), wire: z.string().max(200) })).max(16).optional(),
});
export type RequestControlsReport = z.infer<typeof requestControlsReportSchema>;

export const lastModelRequestRecordSchema = z.object({
  /** The runner's request id, when the request was sent inside a runner attempt. */
  requestId: z.string().optional(),
  capturedAt: z.string(),
  /** `agent_step` for a turn's model step; otherwise the model call's operation (title, compaction, …). */
  purpose: z.string(),
  providerId: z.string(),
  modelId: z.string().optional(),
  method: z.string(),
  url: z.string(),
  headers: z.record(z.string(), z.string()),
  body: z.unknown(),
  bodyTruncated: z.boolean(),
  /** Derived at the wire boundary; never persisted. Legacy agents omit it. */
  documents: contextDocumentManifestSchema.optional(),
  /** The body was not JSON; it is shown as text. */
  bodyIsText: z.boolean().optional(),
  /** Applied and ignored request settings of this request; agents without it omit the field. */
  requestControls: requestControlsReportSchema.optional(),
  /**
   * Registered tools the turn withheld from this request, with the reason for each
   * (specs/turn-tool-withholding.md); absent when nothing was withheld.
   */
  withheldTools: z
    .array(z.object({ name: z.string().max(200), reason: z.string().max(500) }))
    .max(64)
    .optional(),
  /** Prompt cache controls derived from this request's bytes (specs/provider-cache-controls.md). */
  cacheControls: providerCacheControlsSchema.optional(),
  /**
   * The automatic routing decision that chose this request's model and effort tier (row 2565):
   * the difficulty, the tier, the chosen model and why. Agents without automatic routing omit it.
   */
  routing: autoRoutingDecisionSchema.optional(),
});
export type LastModelRequestRecord = z.infer<typeof lastModelRequestRecordSchema>;

export const lastModelRequestResultSchema = z.object({
  sessionId: z.string(),
  request: lastModelRequestRecordSchema.nullable(),
});
export type LastModelRequestResult = z.infer<typeof lastModelRequestResultSchema>;

/** The whole record as indented JSON, for Copy JSON and the CLI. */
export function formatLastModelRequestJson(record: LastModelRequestRecord): string {
  return JSON.stringify(record, null, 2);
}
