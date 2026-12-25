import assert from "node:assert/strict";
import { test } from "node:test";
import { isAllowedServerRequest, normalizeTrustedOrigins } from "../src/requestOrigin.js";

const base = { host: "127.0.0.1:4000", loopbackOnly: true };

test("untrusted origin is refused, same origin and no origin accepted", () => {
  assert.equal(isAllowedServerRequest({ ...base, origin: "https://evil.example" }), false);
  assert.equal(isAllowedServerRequest({ ...base, origin: "http://127.0.0.1:4000" }), true);
  assert.equal(isAllowedServerRequest({ ...base, origin: undefined }), true);
});

test("trusted origins allow only exact matches", () => {
  const trustedOrigins = ["https://App.Example.com/", "not a url", "*"];
  assert.equal(isAllowedServerRequest({ ...base, origin: "https://app.example.com", trustedOrigins }), true);
  assert.equal(isAllowedServerRequest({ ...base, origin: "http://app.example.com", trustedOrigins }), false);
  assert.equal(isAllowedServerRequest({ ...base, origin: "https://other.example.com", trustedOrigins }), false);
  assert.deepEqual(normalizeTrustedOrigins(trustedOrigins), ["https://app.example.com"]);
});

test("trusted origins never bypass the loopback Host check", () => {
  assert.equal(isAllowedServerRequest({ host: "evil.example", loopbackOnly: true, origin: "https://a.example", trustedOrigins: ["https://a.example"] }), false);
});
