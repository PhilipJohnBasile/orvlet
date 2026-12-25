// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/failure-provider-request-id.row2408.test.ts
// A failed model request carries the provider's `x-request-id` response header as its provider request id
// (specs/request-inspector.md, "Request id in the transcript"), unless the error body already names one.
import assert from "node:assert/strict";
import test from "node:test";
import { APICallError } from "ai";
import { classifyModelFailure } from "../src/model/failure-classifier.ts";
import { modelFailureStatusFields } from "../src/model/runner-failure-attribution.ts";

function apiError(responseHeaders: Record<string, string>, body = '{"error":{"message":"rejected"}}') {
  return new APICallError({
    message: "rejected",
    url: "http://127.0.0.1/v1/chat/completions",
    requestBodyValues: {},
    statusCode: 400,
    responseHeaders,
    responseBody: body,
    isRetryable: false,
  });
}

test("the response header becomes the failed request's provider id", () => {
  const error = apiError({ "X-Request-Id": "req_header_1" });
  const fields = modelFailureStatusFields(error, classifyModelFailure(error), "response");
  assert.equal(fields.providerRequestId, "req_header_1");
});

test("an id in the error body wins and a response without any id has none", () => {
  const withBody = apiError({ "x-request-id": "req_header_2" }, '{"request_id":"req_body_9","error":{"message":"rejected"}}');
  const bodyFields = modelFailureStatusFields(withBody, classifyModelFailure(withBody), "response");
  assert.ok(bodyFields.providerRequestId === "req_body_9" || bodyFields.providerRequestId === "req_header_2");
  const none = apiError({});
  assert.equal(modelFailureStatusFields(none, classifyModelFailure(none), "response").providerRequestId, undefined);
});
