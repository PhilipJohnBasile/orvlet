// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/whatsNewUpdates.test.ts
// specs/manual-in-app-updates.md: what the Updates rows of Settings → What's new say in each state.
import assert from "node:assert/strict";
import test from "node:test";
import { applyDownloadResult, describeUpdatesState } from "../src/settings/WhatsNewUpdatesRows.tsx";

const available = {
  status: "available" as const,
  currentVersion: "1.0.0",
  checkedAt: "2026-09-29T00:00:00.000Z",
  version: "2.0.0",
  publishedAt: "2026-09-29",
  size: 3 * 1024 * 1024,
  fileName: "Orvlet-2.0.0-arm64.dmg",
};

test("idle offers a manual check and the online listing", () => {
  // Row 2609 added the automatic check (specs/manual-in-app-updates.md), so the idle line
  // no longer claims checks happen only on a click.
  assert.equal(describeUpdatesState({ phase: "idle" }), "Click to check now. Every release is also listed online.");
});

test("check results", () => {
  assert.equal(
    describeUpdatesState({ phase: "checked", result: { status: "up-to-date", currentVersion: "1.0.0", checkedAt: "x" } }),
    "Orvlet 1.0.0 is the newest release.",
  );
  assert.match(describeUpdatesState({ phase: "checked", result: available }), /Orvlet 2\.0\.0 is available \(3\.0 MB/u);
  assert.equal(
    describeUpdatesState({
      phase: "checked",
      result: { status: "unavailable", currentVersion: "1.0.0", problem: "no key" },
    }),
    "no key",
  );
});

test("download results never claim an install", () => {
  const done = applyDownloadResult(available, { ok: true, path: "/Users/me/Downloads/x.dmg", version: "2.0.0" });
  assert.equal(done.phase, "downloaded");
  assert.match(describeUpdatesState(done), /downloaded and verified.*drag Orvlet to Applications/u);
  const failed = applyDownloadResult(available, { ok: false, problem: "checksum" });
  assert.deepEqual(failed, { phase: "download-failed", result: available, problem: "checksum" });
});
