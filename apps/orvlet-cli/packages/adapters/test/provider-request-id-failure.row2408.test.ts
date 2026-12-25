// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/provider-request-id-failure.row2408.test.ts
// Row 2408: a rejected request (HTTP 400, no usage round) still carries the provider's x-request-id header into
// the failure attribution, so the chat error banner can quote it.
import assert from "node:assert/strict";
import test from "node:test";
import { APICallError } from "ai";
import { modelFailureAttributionFields } from "../src/model/runner-failure-attribution.ts";
import { classifyModelFailure } from "../src/model/failure-classifier.ts";

test("row 2408: failure attribution reads x-request-id from the response headers", () => {
  const error = new APICallError({
    message: "bad request", url: "http://127.0.0.1/v1/chat/completions", requestBodyValues: {},
    statusCode: 400, responseHeaders: { "x-request-id": "req_row2408" }, responseBody: "{}",
  });
  const fields = modelFailureAttributionFields(error, classifyModelFailure(error), "response");
  assert.equal(fields.providerRequestId, "req_row2408");
});

test("row 2408: no header and no body id leaves it unset", () => {
  const error = new APICallError({ message: "bad", url: "http://x", requestBodyValues: {}, statusCode: 400, responseBody: "{}" });
  assert.equal(modelFailureAttributionFields(error, classifyModelFailure(error), "response").providerRequestId, undefined);
});
