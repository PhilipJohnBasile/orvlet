import assert from "node:assert/strict";
import test from "node:test";
import { createModelCatalogPort } from "../src/app/model-catalog-port.ts";
import type { ProviderRegistryModelSource } from "../src/app/provider-registry-model-runtime.ts";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { timelineMarkerRowSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

test("vision helpers require local processing, advertised image support, and current registry facts", () => {
  let revision = 1;
  let baseUrl = "http://127.0.0.1:1234/v1";
  let remote = false;
  let supportsImage = true;
  let modelId = "local-vlm";
  const registry = { getView: () => ({ revision, providers: [{ providerId: "local", config: { api: { baseUrl, privacyFilter: { endpointLocality: remote ? "remote" : undefined } } }, models: [{ modelId, config: { optionSpecs: { reasoningLevel: { values: ["none"] } }, properties: { inputFormat: { supportsImage } } } }] }] }) } as unknown as ProviderRegistryModelSource;
  const catalog = createModelCatalogPort({ registry, currentSelection: () => undefined });
  assert.equal(catalog.listModels()[0]!.localVision, true);
  revision++;
  assert.equal(catalog.listModels()[0]!.localVisionRevision, 2);
  for (const url of ["https://cloud.example/v1", "http://192.168.1.2:1234/v1", "http://localhost.evil.example/v1"]) {
    baseUrl = url; assert.equal(catalog.listModels()[0]!.localVision, undefined);
  }
  baseUrl = "http://localhost:1234/v1"; remote = true;
  assert.equal(catalog.listModels()[0]!.localVision, undefined);
  remote = false; supportsImage = false;
  assert.equal(catalog.listModels()[0]!.localVision, undefined);
  supportsImage = true; modelId = "apple-private-cloud-compute";
  assert.equal(catalog.listModels()[0]!.localVision, undefined);
});

test("vision result notice crosses the validated protocol without changing model selection", () => {
  const projection = new ProductProjection("vision", "epoch");
  let sequence = 0;
  const event = (type: SessionEventType, payload: unknown) => ({ id: `e${++sequence}`, sessionId: "vision", turnId: "t", type, timestamp: new Date(), traceId: "trace", sequenceNumber: sequence, payload }) as SessionEvent;
  projection.applyEvent(event(SessionEventType.ModelSelected, { modelSelection: { providerId: "apple", modelId: "text", options: { reasoningLevel: "none" } }, supportedThoughtLevels: ["none"] }));
  projection.applyEvent(event(SessionEventType.TurnStarted, { turnNumber: 1, input: "Describe this", messageId: "u" }));
  projection.applyEvent(event(SessionEventType.ModelImagesOffloaded, { model: { providerId: "apple", modelId: "text" }, omittedImageCount: 1, describedImageCount: 2, visionModel: { providerId: "engine", modelId: "vlm" } }));
  const row = projection.getSnapshot().rows.window.find((item) => item.kind === "timelineMarker");
  const parsed = timelineMarkerRowSchema.parse(row);
  assert.deepEqual(parsed.marker, { type: "imagesOffloaded", provider: "apple", model: "text", count: 1, describedCount: 2, visionProvider: "engine", visionModel: "vlm" });
  assert.equal(projection.getSnapshot().config.model, "text");
});
