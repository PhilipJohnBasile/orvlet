// Row 3120: pure helpers of the read-only CLIProxyAPI hub limits source
// (specs/cliproxy-hub-row3120.md). Run with:
// pnpm exec tsx --test packages/shared/test/cliproxyHub.row3120.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { formatProviderRateLimitLines } from "../src/provider-rate-limits.js";
import {
  DEFAULT_CLIPROXY_HUB_SETTINGS,
  cliproxyHubCredentialKey,
  claudeWindowsFromSignals,
  codexWindowsFromSignals,
  normalizeCliProxyHubUrl,
  parseCliProxyHubSettingsText,
  serializeCliProxyHubSettings,
  windowsFromCredentialEntry,
  windowsFromHubQuota,
  windowsFromHubSignals,
} from "../src/cliproxy-hub.js";

test("the hub is off by default and its settings file never contains a key", () => {
  assert.equal(DEFAULT_CLIPROXY_HUB_SETTINGS.enabled, false);
  assert.equal(DEFAULT_CLIPROXY_HUB_SETTINGS.url, "");
  const text = serializeCliProxyHubSettings({
    version: 1,
    enabled: true,
    url: "http://127.0.0.1:8317",
  });
  assert.equal(text.includes("management-key"), false);
  assert.deepEqual(parseCliProxyHubSettingsText(text), {
    ok: true,
    settings: { version: 1, enabled: true, url: "http://127.0.0.1:8317" },
  });
  assert.equal(
    parseCliProxyHubSettingsText(
      JSON.stringify({ version: 1, enabled: true, url: "http://127.0.0.1:8317/v8/management" }),
    ).ok,
    false,
    "a stored URL is already normalized; an unnormalized one fails closed",
  );
});

test("the hub URL is http(s), has no credentials, query or fragment, and drops a management suffix", () => {
  assert.deepEqual(normalizeCliProxyHubUrl("http://127.0.0.1:8317/"), {
    ok: true,
    url: "http://127.0.0.1:8317",
  });
  assert.deepEqual(normalizeCliProxyHubUrl("https://hub.example.com/base/v8/management/"), {
    ok: true,
    url: "https://hub.example.com/base",
  });
  assert.deepEqual(normalizeCliProxyHubUrl("https://hub.example.com/base/v0/management"), {
    ok: true,
    url: "https://hub.example.com/base",
  });
  for (const bad of [
    "ftp://hub.example.com",
    "http://user:pass@hub.example.com",
    "http://hub.example.com/?key=secret",
    "http://hub.example.com/#fragment",
    "not-a-url",
  ]) {
    assert.equal(normalizeCliProxyHubUrl(bad).ok, false, bad);
  }
});

test("the management key is scoped to the hub origin, never to another host", () => {
  const key = cliproxyHubCredentialKey("http://127.0.0.1:8317");
  assert.equal(key, "cliproxy-hub:http%3A%2F%2F127.0.0.1%3A8317:management-key");
  assert.equal(
    cliproxyHubCredentialKey("http://127.0.0.1:8317/base"),
    key,
    "a reverse-proxy path does not change the key's origin scope",
  );
  assert.notEqual(cliproxyHubCredentialKey("https://hub.example.com"), key);
  assert.equal(key.includes("secret"), false);
});

test("Codex passive signals become reported windows without inventing values", () => {
  const observedAt = new Date("2026-11-06T12:00:00.000Z");
  const windows = codexWindowsFromSignals(
    {
      "X-Codex-Plan-Type": "pro",
      "X-Codex-Primary-Used-Percent": "37.5",
      "X-Codex-Primary-Window-Minutes": "300",
      "X-Codex-Primary-Reset-At": "1760000000",
      "X-Codex-Secondary-Used-Percent": "80",
      "X-Codex-Secondary-Window-Minutes": "10080",
      "X-Codex-Secondary-Reset-After-Seconds": "3600",
      "X-Codex-Additional-gpt-5-primary-used-percent": "10",
      "X-Codex-Additional-gpt-5-primary-window-minutes": "60",
      "X-Codex-Additional-gpt-5-Limit-Name": "Spark",
      "X-Codex-Additional-bad-primary-used-percent": "150",
      "X-Codex-bengalfox-primary-used-percent": "50",
      "X-Codex-bengalfox-primary-window-minutes": "1440",
    },
    observedAt,
  );
  const byName = new Map(windows.map((window) => [window.name, window]));
  assert.equal(byName.get("5h")?.remainingFraction, 0.625);
  assert.equal(byName.get("5h")?.resetAt, new Date(1_760_000_000_000).toISOString());
  assert.equal(byName.get("7d")?.remainingFraction, 0.2);
  assert.equal(byName.get("7d")?.resetAt, "2026-11-06T13:00:00.000Z");
  assert.equal(byName.get("Spark")?.remainingFraction, 0.9);
  assert.equal(byName.get("bengalfox")?.remainingFraction, 0.5);
  assert.equal(byName.get("bengalfox")?.name, "bengalfox");
  assert.equal(byName.has("bad"), false, "an out-of-range used percent is not shown");
  assert.equal(
    windows.some((window) => window.name === "pro"),
    false,
  );
});

test("Claude unified utilization becomes 5h and 7d windows, and unparsed values are omitted", () => {
  const windows = claudeWindowsFromSignals({
    "Anthropic-Ratelimit-Unified-5h-Utilization": "0.25",
    "Anthropic-Ratelimit-Unified-5h-Reset": "1760000000",
    "Anthropic-Ratelimit-Unified-7d-Utilization": "1",
    "Anthropic-Ratelimit-Unified-7d-Reset": "2026-11-13T12:00:00Z",
    "Anthropic-Ratelimit-Unified-7d_oi-Utilization": "not-a-number",
  });
  const byName = new Map(windows.map((window) => [window.name, window]));
  assert.equal(byName.get("5h")?.remainingFraction, 0.75);
  assert.equal(byName.get("5h")?.resetAt, new Date(1_760_000_000_000).toISOString());
  assert.equal(byName.get("7d")?.remainingFraction, 0);
  assert.equal(byName.get("7d")?.resetAt, "2026-11-13T12:00:00.000Z");
  assert.equal(byName.has("7d_oi"), false);
  assert.deepEqual(claudeWindowsFromSignals({}), []);
  assert.deepEqual(windowsFromHubSignals("gemini", { "X-Codex-Primary-Used-Percent": "1" }), []);
});

test("hub quota buckets use the reported fraction and reset time, including zero", () => {
  const windows = windowsFromHubQuota({
    subscription: { plan: "Pro" },
    groups: [
      {
        displayName: "Standard limits",
        buckets: [
          { window: "5h", remainingFraction: 0.8, resetTime: "2026-11-06T17:00:00Z" },
          { window: "weekly", remainingFraction: 0, resetTime: "2026-11-13T00:00:00Z" },
          { window: "missing", description: "no fraction" },
          { window: "invalid", remaining_fraction: 1.5 },
        ],
      },
    ],
  });
  assert.deepEqual(
    windows.map((window) => window.name),
    ["Standard limits · 5h", "Standard limits · weekly"],
  );
  assert.equal(windows[0]?.remainingFraction, 0.8);
  assert.equal(windows[1]?.remainingFraction, 0);
  assert.equal(windows[1]?.resetAt, "2026-11-13T00:00:00.000Z");
});

test("an account's provider-observed windows and per-model windows are both shown", () => {
  const result = windowsFromCredentialEntry({
    auth_index: "a1",
    provider: "codex",
    quota: {
      observed_at: "2026-11-06T12:00:00Z",
      signals: {
        "X-Codex-Primary-Used-Percent": "40",
        "X-Codex-Primary-Window-Minutes": "300",
        "X-Codex-Primary-Reset-At": "1760000000",
      },
    },
    model_quotas: {
      "gpt-5": {
        observed_at: "2026-11-06T12:00:00Z",
        signals: {
          "X-Codex-Secondary-Used-Percent": "90",
          "X-Codex-Secondary-Window-Minutes": "10080",
        },
      },
    },
  });
  assert.equal(result.observedAt, "2026-11-06T12:00:00.000Z");
  assert.deepEqual(
    result.windows.map((window) => window.name),
    ["5h", "gpt-5: 7d"],
  );
  assert.equal(result.windows[1]?.remainingFraction, 0.1);
});

test("the shared window formatter shows a reported fraction as percent left", () => {
  const lines = formatProviderRateLimitLines(
    {
      providerId: "cliproxyapi-hub",
      observedAt: "2026-11-06T12:00:00.000Z",
      httpStatus: 200,
      windows: [
        {
          name: "5h",
          remainingFraction: 0.75,
          resetAt: "2026-11-06T17:00:00.000Z",
        },
      ],
    },
    { nowMs: Date.parse("2026-11-06T12:00:00.000Z") },
  );
  assert.match(lines[1]!, /^5h: 75% left · resets .+ \(in 5 h\)$/u);
});

test("blank numeric observations never fabricate an unused window", () => {
  assert.deepEqual(codexWindowsFromSignals({ "X-Codex-Primary-Used-Percent": " " }), []);
  assert.deepEqual(
    claudeWindowsFromSignals({ "Anthropic-Ratelimit-Unified-5h-Utilization": "" }),
    [],
  );
});

test("reported names stay in the public window contract and unknown suffixes are not interpreted", () => {
  const windows = windowsFromHubQuota({
    groups: [
      {
        displayName: "x".repeat(120),
        buckets: [{ window: "y".repeat(120), remainingFraction: 0.5 }],
      },
    ],
  });
  assert.equal(windows[0]?.name.length, 64);
  assert.equal(
    claudeWindowsFromSignals({ "Anthropic-Ratelimit-Unified-7d_oi-Utilization": "0.5" })[0]?.name,
    "7d_oi",
  );
});
