import assert from "node:assert/strict";
import test from "node:test";
import type { SessionDebugNetworkEntry } from "@orvlet/shared";
import { failedProviderRequestId } from "../src/ChatErrorBannerWithRequestId.js";

const entry = (statusType: SessionDebugNetworkEntry["statusType"], providerRequestId?: string): SessionDebugNetworkEntry =>
  ({ eventKey: statusType, traceId: "t", recordedAt: 1, statusType, requestHeaders: {}, responseHeaders: {}, requestHeaderCount: 0, responseHeaderCount: 0, ...(providerRequestId ? { providerRequestId } : {}) }) as SessionDebugNetworkEntry;

test("the newest failed attempt's id wins; a later completed attempt clears it", () => {
  assert.equal(failedProviderRequestId([entry("model_request_failed", "req_a"), entry("model_request_failed", "req_b")]), "req_b");
  assert.equal(failedProviderRequestId([entry("model_request_failed", "req_a"), entry("model_request_completed")]), undefined);
  assert.equal(failedProviderRequestId([entry("model_request_failed"), entry("model_retry_scheduled")]), undefined);
  assert.equal(failedProviderRequestId([]), undefined);
});
