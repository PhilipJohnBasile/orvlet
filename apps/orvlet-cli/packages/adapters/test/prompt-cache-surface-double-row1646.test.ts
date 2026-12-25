// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/prompt-cache-surface-double-row1646.test.ts
// specs/provider-cache-controls.md, "Test-only cache surface doubles" (ledger row 1646): a loopback
// provider double may stand in for the Anthropic or Orvlet Engine cache surface only under an
// isolated home, only for loopback http origins with a port and only with the real path rule. Real
// hosts keep their surfaces and a public host can never be declared.
import assert from "node:assert/strict";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { providerCacheControlsSchema } from "@orvlet/shared/provider-cache-controls";
import {
  PROMPT_CACHE_SURFACE_DOUBLES_ENV,
  declaredTestCacheSurface,
  parsePromptCacheSurfaceDoubles,
  runsUnderIsolatedHome,
} from "../src/model/prompt-cache-surface-doubles.ts";
import { describeWireCacheControls, providerCacheSurface } from "../src/model/provider-cache-controls-row-1500.ts";

const isolated = { processHome: "/tmp/orvlet-test-home", accountHome: "/Users/someone" };

test("declarations are parsed only under an isolated home, for loopback http origins with a port", () => {
  const declared = parsePromptCacheSurfaceDoubles(
    [
      "anthropic@http://127.0.0.1:5101",
      " orvlet-engine@http://[::1]:5102/v1 ",
      "anthropic@http://localhost:5103",
      "anthropic@https://127.0.0.1:5104", // not http
      "anthropic@http://127.0.0.1", // no explicit port
      "anthropic@http://api.anthropic.com:80", // not loopback
      "anthropic@http://10.0.0.2:5105", // a private address is still not loopback
      "openai@http://127.0.0.1:5106", // not declarable
      "other@http://127.0.0.1:5107",
      "no-at-sign",
      "anthropic@not a url",
    ].join(","),
    isolated,
  );
  assert.deepEqual([...declared.entries()], [
    ["http://127.0.0.1:5101", "anthropic"],
    ["http://[::1]:5102", "orvlet-engine"],
    ["http://localhost:5103", "anthropic"],
  ]);
  assert.equal(parsePromptCacheSurfaceDoubles("anthropic@http://127.0.0.1:5101", { processHome: "/Users/someone", accountHome: "/Users/someone" }).size, 0, "the account's own home");
  assert.equal(parsePromptCacheSurfaceDoubles("anthropic@http://127.0.0.1:5101", { processHome: "/Users/someone/", accountHome: "/Users/someone" }).size, 0, "the same home written differently");
  assert.equal(parsePromptCacheSurfaceDoubles("anthropic@http://127.0.0.1:5101", { processHome: "/tmp/x", accountHome: undefined }).size, 0, "an unreadable account home");
  assert.equal(parsePromptCacheSurfaceDoubles(undefined, isolated).size, 0);
  const many = Array.from({ length: 12 }, (_, index) => `anthropic@http://127.0.0.1:${6000 + index}`).join(",");
  assert.equal(parsePromptCacheSurfaceDoubles(many, isolated).size, 8, "at most 8 entries");
  assert.equal(runsUnderIsolatedHome("/a", "/b"), true);
  assert.equal(runsUnderIsolatedHome("", "/b"), false);
});

test("a declared double gets the surface with the real path rule and is marked as a test double", () => {
  // The process-level gate opens only under an isolated HOME (os.homedir() reads HOME).
  const previousHome = process.env.HOME;
  process.env.HOME = join(tmpdir(), "orvlet-row1646-isolated-home");
  assert.equal(runsUnderIsolatedHome(homedir(), userInfo().homedir), true);
  const previous = process.env[PROMPT_CACHE_SURFACE_DOUBLES_ENV];
  process.env[PROMPT_CACHE_SURFACE_DOUBLES_ENV] = "anthropic@http://127.0.0.1:5201,orvlet-engine@http://127.0.0.1:5202";
  try {
    assert.equal(declaredTestCacheSurface("http://127.0.0.1:5201"), "anthropic");
    assert.equal(providerCacheSurface("double", "http://127.0.0.1:5201/v1/messages"), "anthropic");
    assert.equal(providerCacheSurface("double", "http://127.0.0.1:5201/v1/chat/completions"), "other", "anthropic needs /messages");
    assert.equal(providerCacheSurface("double", "http://127.0.0.1:5202/v1/chat/completions"), "orvlet-engine");
    assert.equal(providerCacheSurface("double", "http://127.0.0.1:5202/chat/completions"), "other", "the engine needs /v1/");
    assert.equal(providerCacheSurface("double", "http://127.0.0.1:5203/v1/messages"), "other", "an undeclared port");
    // Real hosts are unchanged and never marked.
    assert.equal(providerCacheSurface("p", "https://api.anthropic.com/v1/messages"), "anthropic");
    assert.equal(providerCacheSurface("p", "https://gateway.example/v1/messages"), "other");
    const report = describeWireCacheControls({
      providerId: "double",
      url: "http://127.0.0.1:5201/v1/messages",
      body: {
        system: [{ type: "text", text: "a", cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: [{ type: "text", text: "q" }] }],
      },
    });
    assert.ok(report);
    providerCacheControlsSchema.parse(report);
    assert.equal(report.surface, "anthropic");
    assert.equal(report.testDouble, true);
    assert.deepEqual(report.breakpoints, { state: "sent", count: 1, ttls: ["default"] });
    const real = describeWireCacheControls({
      providerId: "p",
      url: "https://api.anthropic.com/v1/messages",
      body: { system: [{ type: "text", text: "a", cache_control: { type: "ephemeral" } }], messages: [] },
    });
    assert.equal(real?.testDouble, undefined, "a real provider is never marked as a double");
  } finally {
    if (previous === undefined) delete process.env[PROMPT_CACHE_SURFACE_DOUBLES_ENV];
    else process.env[PROMPT_CACHE_SURFACE_DOUBLES_ENV] = previous;
    process.env.HOME = previousHome;
  }
});

test("under the account's own home the variable is ignored", () => {
  const previousHome = process.env.HOME;
  const previous = process.env[PROMPT_CACHE_SURFACE_DOUBLES_ENV];
  process.env.HOME = userInfo().homedir;
  process.env[PROMPT_CACHE_SURFACE_DOUBLES_ENV] = "anthropic@http://127.0.0.1:5301";
  try {
    assert.equal(declaredTestCacheSurface("http://127.0.0.1:5301"), undefined);
    assert.equal(providerCacheSurface("double", "http://127.0.0.1:5301/v1/messages"), "other");
  } finally {
    if (previous === undefined) delete process.env[PROMPT_CACHE_SURFACE_DOUBLES_ENV];
    else process.env[PROMPT_CACHE_SURFACE_DOUBLES_ENV] = previous;
    process.env.HOME = previousHome;
  }
});

test("without the variable a loopback double stays an unknown endpoint", () => {
  const previous = process.env[PROMPT_CACHE_SURFACE_DOUBLES_ENV];
  delete process.env[PROMPT_CACHE_SURFACE_DOUBLES_ENV];
  try {
    assert.equal(providerCacheSurface("double", "http://127.0.0.1:5201/v1/messages"), "other");
    assert.equal(declaredTestCacheSurface("http://127.0.0.1:5201"), undefined);
  } finally {
    if (previous !== undefined) process.env[PROMPT_CACHE_SURFACE_DOUBLES_ENV] = previous;
  }
});
