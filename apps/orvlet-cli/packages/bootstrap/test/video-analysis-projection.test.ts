import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { timelineMarkerRowSchema, v4AttachmentReadResultSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { ConversationV4GatewayAttachmentPreviewsMethods } from "../src/orvlet-protocol-v4/v4-gateway-leaf-attachment-previews.ts";

let seq = 0;
const event = (type: SessionEventType, payload: unknown): SessionEvent => ({ id: `v${++seq}`, sessionId: "video", turnId: "t", type, payload,
  timestamp: new Date(), traceId: "trace", sequenceNumber: seq }) as SessionEvent;
const progress = (status = "running", reportUri?: string) => event(SessionEventType.VideoAnalysisProgress, {
  analysisId: "same-analysis", filename: "movie.mp4", processedSeconds: status === "running" ? 10 : 23,
  totalSeconds: 23, status, detail: "Visuals and transcript", ...(reportUri ? { reportUri } : {}),
});

test("video progress updates one stable row and validates the report marker", () => {
  const projection = new ProductProjection("video", "epoch");
  projection.applyEvent(event(SessionEventType.TurnStarted, { turnNumber: 1, input: "Watch", messageId: "u" }));
  projection.applyEvent(progress());
  const row = projection.getSnapshot().rows.window.find((r) => r.kind === "timelineMarker");
  projection.applyEvent(progress("complete", "orvlet-artifact://video/report.md"));
  const markers = projection.getSnapshot().rows.window.filter((r) => r.kind === "timelineMarker");
  assert.equal(markers.length, 1); assert.equal(markers[0]!.rowId, row!.rowId);
  assert.ok(timelineMarkerRowSchema.safeParse(markers[0]).success);
});

test("stopped turns finalize running video markers instead of leaving a spinner", () => {
  const projection = new ProductProjection("video", "epoch");
  projection.applyEvent(event(SessionEventType.TurnStarted, { turnNumber: 1, input: "Watch", messageId: "u" }));
  projection.applyEvent(progress());
  projection.applyEvent(event(SessionEventType.TurnComplete, { resultType: "cancelled", duration: 50 }));
  const row = projection.getSnapshot().rows.window.find((r) => r.kind === "timelineMarker");
  assert.equal(row?.kind === "timelineMarker" && row.marker.type === "videoAnalysis" && row.marker.status, "partial");
});

test("report preview requires the recorded marker and exact session ownership", () => {
  const resolve = (ConversationV4GatewayAttachmentPreviewsMethods.prototype as unknown as { resolveReadableMediaAttachment: (...args: unknown[]) => unknown }).resolveReadableMediaAttachment;
  const marker = { kind: "timelineMarker", marker: { type: "videoAnalysis", reportUri: "orvlet-artifact://video/report.md" } };
  const publisher = { getSnapshot: () => ({ rows: { window: [marker] } }) };
  assert.ok(resolve.call({}, publisher, "video", marker.marker.reportUri));
  assert.equal(resolve.call({}, publisher, "other", marker.marker.reportUri), null);
  assert.equal(resolve.call({}, publisher, "video", "orvlet-artifact://video/unrecorded.md"), null);
  marker.marker.reportUri = "/tmp/private.txt";
  assert.equal(resolve.call({}, publisher, "video", marker.marker.reportUri), null);
});

test("report bytes survive the service response protocol while non-previewable types stay unsupported", () => {
  const result = { dataBase64: Buffer.from("# Video analysis").toString("base64"), mediaType: "text/markdown", totalBytes: 16, nextOffset: null };
  assert.ok(v4AttachmentReadResultSchema.safeParse(result).success);
  // Row 2392 widened the read result to every previewable kind, text documents included
  // (attachmentPreviewKind in @orvlet/shared); only kinds with no in-app preview stay out.
  assert.equal(v4AttachmentReadResultSchema.safeParse({ ...result, mediaType: "text/plain" }).success, true);
  assert.equal(v4AttachmentReadResultSchema.safeParse({ ...result, mediaType: "application/zip" }).success, false);
  assert.equal(v4AttachmentReadResultSchema.safeParse({ ...result, mediaType: "application/octet-stream" }).success, false);
});
