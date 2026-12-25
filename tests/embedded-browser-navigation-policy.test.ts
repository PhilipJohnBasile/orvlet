import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isAllowedEmbeddedBrowserNewWindowUrl,
  isAllowedEmbeddedBrowserUrl,
  redactEmbeddedBrowserUrlForLog,
} from "../packages/desktop/src/main/embeddedBrowserNavigationPolicy.js";

test("embedded browser navigation accepts its documented page protocols", () => {
  for (const url of [
    "about:blank",
    "data:text/html,hello",
    "http://127.0.0.1:8080/",
    "https://example.com/",
    "orvlet-browser-restore://session/tab",
  ]) {
    assert.equal(isAllowedEmbeddedBrowserUrl(url), true, url);
  }
});

test("embedded browser navigation rejects unsupported schemes and invalid URLs", () => {
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "not a URL"]) {
    assert.equal(isAllowedEmbeddedBrowserUrl(url), false, url);
  }
});

test("new embedded browser windows are restricted to HTTP and HTTPS", () => {
  assert.equal(isAllowedEmbeddedBrowserNewWindowUrl("https://example.com/"), true);
  assert.equal(isAllowedEmbeddedBrowserNewWindowUrl("http://localhost:3000/"), true);
  assert.equal(isAllowedEmbeddedBrowserNewWindowUrl("data:text/html,hello"), false);
  assert.equal(isAllowedEmbeddedBrowserNewWindowUrl("file:///etc/passwd"), false);
});

test("redactEmbeddedBrowserUrlForLog strips credentials, queries, and fragments", () => {
  assert.equal(
    redactEmbeddedBrowserUrlForLog("https://user:secretPass@evil.example/path?token=abc#frag"),
    "https://evil.example/path",
  );
  assert.equal(redactEmbeddedBrowserUrlForLog("javascript:alert('secret')"), "javascript://[redacted]");
  assert.equal(redactEmbeddedBrowserUrlForLog("not a url"), "[invalid-url]");
});
