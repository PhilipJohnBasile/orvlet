// specs/provider-neutral-models.md, "Test override": with ORVLET_LOCAL_RUNTIME_DETECTION=off no default
// runtime port is probed; only saved providers' base URLs are. The fetch is a recorder, so nothing
// here reaches a real runtime.
import assert from "node:assert/strict";
import test from "node:test";
import {
  defaultLocalRuntimeCandidates,
  detectLocalRuntimes,
  LOCAL_RUNTIME_CANDIDATES,
  LOCAL_RUNTIME_DETECTION_ENV,
} from "../src/model-provider/providerLocalRuntimeDetection.js";
import { createLocalRuntimeOperations } from "../src/model-provider/providerLocalRuntimeOperations.js";

function recorder() {
  const urls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    urls.push(String(input instanceof Request ? input.url : input));
    throw new TypeError("fetch failed: recorder");
  }) as typeof fetch;
  return { urls, fetchImpl };
}

test("the switch empties the default candidates; other values keep them", () => {
  for (const value of ["off", "OFF", "0", "false", "no"]) {
    assert.deepEqual(defaultLocalRuntimeCandidates({ [LOCAL_RUNTIME_DETECTION_ENV]: value }), []);
  }
  assert.equal(defaultLocalRuntimeCandidates({}), LOCAL_RUNTIME_CANDIDATES);
  assert.equal(defaultLocalRuntimeCandidates({ [LOCAL_RUNTIME_DETECTION_ENV]: "on" }), LOCAL_RUNTIME_CANDIDATES);
});

test("with detection off, Detect and the Local models page ask only saved providers", async (t) => {
  const previous = process.env[LOCAL_RUNTIME_DETECTION_ENV];
  process.env[LOCAL_RUNTIME_DETECTION_ENV] = "off";
  t.after(() => {
    if (previous === undefined) delete process.env[LOCAL_RUNTIME_DETECTION_ENV];
    else process.env[LOCAL_RUNTIME_DETECTION_ENV] = previous;
  });
  const detect = recorder();
  assert.deepEqual(await detectLocalRuntimes({ fetchImpl: detect.fetchImpl, timeoutMs: 50 }), []);
  assert.deepEqual(detect.urls, [], "no default port is probed");

  const page = recorder();
  const operations = createLocalRuntimeOperations({ fetchImpl: page.fetchImpl });
  await operations.listLocalRuntimes(["http://127.0.0.1:18524/v1"]);
  assert.ok(page.urls.length > 0);
  assert.ok(page.urls.every((url) => url.startsWith("http://127.0.0.1:18524/")), page.urls.join("\n"));
});
