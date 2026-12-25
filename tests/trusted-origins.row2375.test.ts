// Run with: node --import tsx --test tests/trusted-origins.row2375.test.ts
// Row 2375: the settings list of trusted browser origins, and its path to the engine options.
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeTrustedOrigin, normalizeTrustedOrigins } from "../packages/shared/src/trustedOrigins.ts";
import { buildOrvletEngineOptions } from "../packages/shared/src/orvlet-engine-options.ts";

test("only plain http(s) origins survive; paths, credentials and repeats are dropped", () => {
  assert.equal(normalizeTrustedOrigin(" http://LocalHost:5173/ "), "http://localhost:5173");
  assert.equal(normalizeTrustedOrigin("https://app.example.com"), "https://app.example.com");
  for (const bad of ["localhost:5173", "ftp://x", "http://x/path", "http://u:p@x", "http://x?a=1", "*", ""]) {
    assert.equal(normalizeTrustedOrigin(bad), null, bad);
  }
  assert.deepEqual(normalizeTrustedOrigins(["http://a.test", "http://a.test/", "nope", 5, "https://b.test"]), ["http://a.test", "https://b.test"]);
  assert.deepEqual(normalizeTrustedOrigins("x"), []);
  assert.equal(normalizeTrustedOrigins(Array.from({ length: 40 }, (_, n) => `http://h${n}.test`)).length, 20);
});

test("the engine options carry the list, and nothing when it is empty", () => {
  const withList = buildOrvletEngineOptions({ orvletEngineTrustedOrigins: ["http://a.test", "bad"] } as never, "/tmp/orvlet-data", "/tmp/home");
  assert.deepEqual(withList.trustedOrigins, ["http://a.test"]);
  const without = buildOrvletEngineOptions({} as never, "/tmp/orvlet-data", "/tmp/home");
  assert.equal("trustedOrigins" in without, false);
});
