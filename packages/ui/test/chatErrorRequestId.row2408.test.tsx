import assert from "node:assert/strict";
import test from "node:test";
import { latestProviderRequestId } from "../src/ChatErrorBannerWithRequestId.js";

test("row 2408: latest round with an id wins", () => {
  const r = (providerRequestId?: string) => ({ providerRequestId }) as never;
  assert.equal(latestProviderRequestId([r("a"), r("b"), r()]), "b");
  assert.equal(latestProviderRequestId([r(), r("  ")]), undefined);
  assert.equal(latestProviderRequestId([]), undefined);
});
