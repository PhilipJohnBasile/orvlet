// Run with: pnpm exec tsx --test tests/desktop-log-redaction.test.ts
// specs/native-desktop-edges.md, "Generate Diagnostic Report" and the log export: the real
// `sanitizeSensitiveLogContent` redacts secrets in the shapes the Main log actually writes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sanitizeSensitiveLogContent } from "../packages/desktop/src/main/exportLogs.ts";

const PREFIX = "[2026-09-25 12:00:00.000] [info] [pid:1] [main] ";

test("secrets after a log line prefix, nested in objects, escaped or bare are redacted", () => {
  const cases: Array<[string, string]> = [
    ['config {"provider":{"apiKey":"sk-1-SECRET"}}', "sk-1-SECRET"],
    ['request {"headers":{"Authorization":"Basic SECRETJJJ"}}', "SECRETJJJ"],
    ['spawn {"env":{"OPENAI_API_KEY":"sk-3-SECRET"}}', "sk-3-SECRET"],
    ["spawn env OPENAI_API_KEY=sk-live-SECRETBBB PATH=/bin", "SECRETBBB"],
    ["headers Authorization: Basic dXNlcjpwYXNzU0VDUkVU", "dXNlcjpwYXNzU0VDUkVU"],
    ["x-api-key: sk-live-SECRETCCC", "SECRETCCC"],
    ['logged "{\\"apiKey\\":\\"sk-live-SECRETEEE\\"}"', "SECRETEEE"],
    ["request failed: Incorrect API key provided: sk-proj-SECRETDDDDDDDDDDDD", "SECRETDDDD"],
    ["token ghp_SECRETNNNNNNNNNNNNNNNNNNNNNNNNNNNN rejected", "ghp_SECRET"],
  ];
  for (const [line, secret] of cases) {
    const out = sanitizeSensitiveLogContent(`${PREFIX}${line}`);
    assert.ok(!out.includes(secret), `leaked in: ${out}`);
    assert.ok(out.startsWith(PREFIX), "the line prefix is kept");
  }
});

test("ordinary log text is kept", () => {
  const lines = [
    '{"sessionId":"ses_1","input_tokens":12,"max_tokens":4096,"author":"me"}',
    "spawn env PATH=/bin HOME=/Users/me",
    "request failed: connection refused",
    "Status: ok, retries: 2",
  ];
  for (const line of lines) {
    assert.equal(sanitizeSensitiveLogContent(`${PREFIX}${line}`), `${PREFIX}${line}`);
  }
});
