import assert from "node:assert/strict";
import test from "node:test";
import {
  formatProviderRateLimitLines,
  parseProviderRateLimitHeaders,
} from "../packages/shared/src/provider-rate-limits.ts";

const NOW = Date.parse("2026-09-30T16:00:00.000Z");

test("current HTTPAPI RateLimit fields associate live usage with reported quota policies", () => {
  const snapshot = parseProviderRateLimitHeaders({
    providerId: "example",
    httpStatus: 200,
    nowMs: NOW,
    headers: [
      [
        "RateLimit-Policy",
        '"burst";q=100;w=60;qu="requests";comment=%"burst%20policy", "daily";q=1000;w=86400;pk=:YWJj:',
      ],
      ["ratelimit-policy", '"payload";q=500000;qu="content-bytes";w=60'],
      ["RateLimit", '"burst";r=50;t=30;active, "daily";r=925;t=80;pk=:YWJj:'],
      ["ratelimit", '"payload";r=300000;t=60'],
    ],
  });

  assert.ok(snapshot);
  assert.deepEqual(
    snapshot.windows.map((window) => ({
      name: window.name,
      unit: window.unit,
      limit: window.limit,
      remaining: window.remaining,
      policyWindowSeconds: window.policyWindowSeconds,
      effectiveWindowSeconds: window.effectiveWindowSeconds,
      resetAt: window.resetAt,
    })),
    [
      {
        name: "burst",
        unit: "requests",
        limit: 100,
        remaining: 50,
        policyWindowSeconds: 60,
        effectiveWindowSeconds: 30,
        resetAt: undefined,
      },
      {
        name: "daily",
        unit: "requests",
        limit: 1000,
        remaining: 925,
        policyWindowSeconds: 86400,
        effectiveWindowSeconds: 80,
        resetAt: undefined,
      },
      {
        name: "payload",
        unit: "content-bytes",
        limit: 500000,
        remaining: 300000,
        policyWindowSeconds: 60,
        effectiveWindowSeconds: 60,
        resetAt: undefined,
      },
    ],
  );
  assert.match(
    formatProviderRateLimitLines(snapshot, { nowMs: NOW })[1]!,
    /^Burst \(requests\): 50 of 100 left · effective window 30 s · policy window 1 min$/u,
  );
});

test("RateLimit remains useful when the provider omits its separate policy field", () => {
  const snapshot = parseProviderRateLimitHeaders({
    providerId: "example",
    httpStatus: 200,
    nowMs: NOW,
    headers: { ratelimit: '"default";r=8;t=5' },
  });

  assert.deepEqual(snapshot?.windows, [
    { name: "default", remaining: 8, effectiveWindowSeconds: 5 },
  ]);
  assert.match(
    formatProviderRateLimitLines(snapshot!, { nowMs: NOW })[1]!,
    /8 left · effective window 5 s/u,
  );
});

test("RateLimit-Policy alone reports the provider's configured quota without inventing usage or reset time", () => {
  const snapshot = parseProviderRateLimitHeaders({
    providerId: "example",
    httpStatus: 200,
    nowMs: NOW,
    headers: { "ratelimit-policy": '"concurrent";q=4;qu="concurrent-requests";w=10' },
  });

  assert.deepEqual(snapshot?.windows, [
    { name: "concurrent", unit: "concurrent-requests", limit: 4, policyWindowSeconds: 10 },
  ]);
  assert.match(
    formatProviderRateLimitLines(snapshot!, { nowMs: NOW })[1]!,
    /limit 4 · policy window 10 s/u,
  );
});

test("different reported partition keys do not combine a policy with another usage window", () => {
  const snapshot = parseProviderRateLimitHeaders({
    providerId: "example",
    httpStatus: 200,
    nowMs: NOW,
    headers: {
      "ratelimit-policy": '"default";q=100;pk=:YWJj:',
      ratelimit: '"default";r=50;pk=:ZGVm:',
    },
  });

  assert.deepEqual(snapshot?.windows, [
    { name: "default", remaining: 50 },
    { name: "default", unit: "requests", limit: 100 },
  ]);
  assert.ok(!JSON.stringify(snapshot).includes("YWJj"));
  assert.ok(!JSON.stringify(snapshot).includes("ZGVm"));
});

test("malformed IETF fields are ignored without losing an independent Retry-After", () => {
  const snapshot = parseProviderRateLimitHeaders({
    providerId: "example",
    httpStatus: 429,
    nowMs: NOW,
    headers: { ratelimit: '"default";r=not-an-integer;t=30', "retry-after": "5" },
  });

  assert.deepEqual(snapshot?.windows, []);
  assert.equal(snapshot?.retryAfterAt, new Date(NOW + 5_000).toISOString());
});

test("structured-list parsing is bounded to 16 items and 4,096 characters", () => {
  const list = Array.from(
    { length: 18 },
    (_, index) => '"policy' + index + '";r=' + index + ";t=30",
  ).join(",");
  const snapshot = parseProviderRateLimitHeaders({
    providerId: "example",
    httpStatus: 200,
    nowMs: NOW,
    headers: { ratelimit: list },
  });

  assert.equal(snapshot?.windows.length, 16);
  assert.equal(snapshot?.windows[0]?.name, "policy0");
  assert.equal(snapshot?.windows[15]?.name, "policy15");
  const oversized = '"default";r=1;t=1;comment="' + "x".repeat(4_100) + '"';
  assert.equal(
    parseProviderRateLimitHeaders({
      providerId: "example",
      httpStatus: 200,
      nowMs: NOW,
      headers: { ratelimit: oversized },
    }),
    null,
  );
});

test("invalid structured-field syntax is ignored", () => {
  assert.equal(
    parseProviderRateLimitHeaders({
      providerId: "example",
      httpStatus: 200,
      nowMs: NOW,
      headers: { "ratelimit-policy": '"default" ;q=10' },
    }),
    null,
  );
  assert.equal(
    parseProviderRateLimitHeaders({
      providerId: "example",
      httpStatus: 200,
      nowMs: NOW,
      headers: { "ratelimit-policy": '"default";q=10;comment=%"%FF"' },
    }),
    null,
  );
});
