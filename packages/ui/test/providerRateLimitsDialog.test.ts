import assert from "node:assert/strict";
import test from "node:test";
import { parseV4VisibleSlashCommand } from "../src/v4/slashCommands.js";
import { accountNamesFromView, summarizeProviderRateLimits } from "../src/session-diagnostics/ProviderRateLimitsDialog.js";

// specs/rate-limits-and-reset.md: the dialog's lines and the composer's /limits.
test("the dialog groups the reported windows by provider", () => {
  const now = Date.parse("2026-09-30T12:00:00.000Z");
  const groups = summarizeProviderRateLimits(
    [
      {
        providerId: "anthropic",
        observedAt: "2026-09-30T11:59:58.000Z",
        httpStatus: 429,
        windows: [{ name: "input-tokens", limit: 40000, remaining: 0, resetAt: "2026-09-30T12:01:00.000Z" }],
        retryAfterAt: "2026-09-30T12:00:30.000Z",
      },
    ],
    now,
  );
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.providerId, "anthropic");
  assert.match(groups[0]!.lines[0]!, /^anthropic · reported .+ · HTTP 429$/u);
  assert.match(groups[0]!.lines[1]!, /^Input tokens: 0 of 40,000 left · resets .+ \(in 1 min\)$/u);
  assert.match(groups[0]!.lines[2]!, /^Retry after .+ \(in 30 s\)$/u);
});

test("/limits is a local command without arguments", () => {
  assert.deepEqual(parseV4VisibleSlashCommand("/limits"), { kind: "limits", displayText: "/limits" });
  assert.equal(parseV4VisibleSlashCommand("/limits now"), null);
  assert.equal(parseV4VisibleSlashCommand("/limits", [{}]), null);
});

test("records are named by the account that holds their credential", () => {
  const names = accountNamesFromView({
    providers: [
      { effectiveConfig: { access: { accounts: { entries: [{ name: "Work", credentialRef: "provider:w" }, { name: "Personal", credentialRef: "provider:p" }] } } } },
      { effectiveConfig: {} },
    ],
  });
  const [group] = summarizeProviderRateLimits(
    [{ providerId: "openai", credentialRef: "provider:w", observedAt: "2026-09-30T12:00:00.000Z", httpStatus: 200, windows: [] }],
    Date.parse("2026-09-30T12:00:01.000Z"),
    names,
  );
  assert.match(group!.lines[0]!, /^openai · account Work · reported /u);
});
