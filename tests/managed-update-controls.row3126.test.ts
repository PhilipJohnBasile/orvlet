// Run with: pnpm exec tsx --test tests/managed-update-controls.row3126.test.ts
// Row 3126 (specs/managed-policy.md, "Update controls"): an administrator can lock the update check
// off and point it at an https mirror of the signed feed; the official public key still verifies it.
import assert from "node:assert/strict";
import test from "node:test";
import { createDesktopUpdates } from "../packages/desktop/src/main/updates/desktopUpdates.ts";
import { applyManagedReleaseFeedMirror, resolveReleaseFeedConfig } from "../packages/shared/src/release-feed.ts";

const KEY = Buffer.alloc(32, 7).toString("base64");
const OFFICIAL = { url: "https://releases.example.org/feed.json", publicKey: KEY };

test("a mirror replaces the feed address and keeps the official public key; http and junk are refused", () => {
  const official = resolveReleaseFeedConfig({}, OFFICIAL, false);
  assert.ok(official.ok);
  const mirrored = applyManagedReleaseFeedMirror(official, "https://mirror.corp.example/orvlet/feed.json");
  assert.deepEqual(mirrored, { ok: true, config: { url: "https://mirror.corp.example/orvlet/feed.json", publicKey: KEY } });
  assert.deepEqual(applyManagedReleaseFeedMirror(official, undefined), official);
  for (const bad of ["http://mirror.corp.example/feed.json", "ftp://x/y", "not a url"]) {
    const result = applyManagedReleaseFeedMirror(official, bad);
    assert.equal(result.ok, false, bad);
  }
});

test("a locked-off check makes no request; a mirror is the address that is asked (not the official one)", async () => {
  const requested: string[] = [];
  const fetchStub = async (url: string) => {
    requested.push(url);
    return new Response("not found", { status: 404 });
  };
  const base = {
    currentVersion: () => "2026.1.1.1",
    allowOverrides: false,
    resolveConfig: () => resolveReleaseFeedConfig({}, OFFICIAL, false),
    fetch: fetchStub as never,
    downloadsDirectory: () => "/nonexistent",
  };

  const off = await createDesktopUpdates({ ...base, managed: async () => ({ checkOff: true }) }).check();
  assert.equal(off.status, "unavailable");
  assert.match(("problem" in off && off.problem) || "", /administrator/u);
  assert.equal(requested.length, 0, "no request while the administrator turned checks off");

  // Control: with no administrator the official address is asked.
  await createDesktopUpdates(base).check();
  assert.ok(requested[0]?.startsWith("https://releases.example.org/"), requested[0]);

  requested.length = 0;
  const mirrored = await createDesktopUpdates({ ...base, managed: async () => ({ checkOff: false, mirrorUrl: "https://mirror.corp.example/orvlet/feed.json" }) }).check();
  assert.equal(mirrored.status, "failed", "a 404 mirror is a failed check, never a silent fallback to the official feed");
  assert.ok(requested.length > 0 && requested.every((url) => url.startsWith("https://mirror.corp.example/")), requested.join(","));

  requested.length = 0;
  const bad = await createDesktopUpdates({ ...base, managed: async () => ({ checkOff: false, mirrorUrl: "http://mirror.corp.example/feed.json" }) }).check();
  assert.equal(bad.status, "unavailable");
  assert.equal(requested.length, 0);
});
