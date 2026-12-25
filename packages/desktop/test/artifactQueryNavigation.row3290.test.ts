// Row 3290 (specs/artifacts.md): an MCP App frame cannot navigate to its own URL plus a query string. The partition's
// request filter cancels the load before the protocol handler, so the first document and its bootstrap port stay.
import assert from "node:assert/strict";
import test from "node:test";
import { decideArtifactPartitionRequest, isArtifactNavigationAllowed } from "../src/main/artifacts/artifactSandboxPolicy.js";

const APP = `orvlet-artifact://mcp-${"a".repeat(40)}/${"b".repeat(64)}/app.html`;
const none = () => [] as string[];

test("the app's own URL loads, the same URL with a query string, credentials or an encoded dot segment is cancelled", () => {
  assert.equal(decideArtifactPartitionRequest({ url: APP, resourceType: "subFrame", pageUrl: APP }, none), "allow");
  for (const url of [`${APP}?second=1`, APP.replace("mcp-", "user:pw@mcp-"), APP.replace("/app.html", "/%2e%2e/app.html")]) {
    assert.equal(decideArtifactPartitionRequest({ url, resourceType: "subFrame", pageUrl: APP }, none), "cancel", url);
  }
});

test("a bare trailing '?' (empty query) parses as the app's own URL and loads; it is a new document, cut off like a reload", () => {
  // WHATWG URL gives an empty search for "app.html?", so this is the same resource as the app URL. Loading it replaces
  // the document, and a replaced document gets no answers (the live fixture proves that with location.reload()).
  assert.equal(decideArtifactPartitionRequest({ url: `${APP}?`, resourceType: "subFrame", pageUrl: APP }, none), "allow");
  assert.equal(isArtifactNavigationAllowed(APP, `${APP}?`), true);
});

test("the will-navigate guard refuses an unparsable query URL as well", () => {
  assert.equal(isArtifactNavigationAllowed(APP, `${APP}?second=1`), false);
});
