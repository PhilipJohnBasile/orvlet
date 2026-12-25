import assert from "node:assert/strict";
import test from "node:test";
import { handleAppshotDelivery } from "../src/root/useAppshotIntake.js";

test("an appshot becomes an image file for the listening composer", async () => {
  const attached: File[] = [];
  const outcome = handleAppshotDelivery(
    { ok: true, app: "Preview", mimeType: "image/jpeg", data: "QUJD", width: 3, height: 1, capturedAt: new Date(2026, 0, 2, 3, 4, 5).getTime() },
    (file) => {
      attached.push(file);
      return true;
    },
  );
  assert.deepEqual(outcome, { kind: "attached" });
  assert.equal(attached[0]?.name, "Window capture Preview 03-04-05.jpg");
  assert.equal(attached[0]?.type, "image/jpeg");
  assert.equal(await attached[0]?.text(), "ABC");
});

test("without a listening composer, or after a failed capture, the window says why", () => {
  const none = handleAppshotDelivery(
    { ok: true, app: "Preview", mimeType: "image/png", data: "QUJD", width: 3, height: 1, capturedAt: 0 },
    () => false,
  );
  assert.deepEqual(none, { kind: "no-composer" });
  const missing = handleAppshotDelivery({ ok: false, code: "screen_recording_permission_missing" }, () => true);
  assert.equal(missing.kind, "failed");
  assert.ok(missing.kind === "failed" && missing.offerPermissionSettings);
  assert.match(missing.kind === "failed" ? missing.message : "", /Screen Recording/u);
  const forbidden = handleAppshotDelivery({ ok: false, code: "app_forbidden", app: "1Password" }, () => true);
  assert.ok(forbidden.kind === "failed" && !forbidden.offerPermissionSettings && forbidden.message.includes("1Password"));
});

test("a pending capture stays until a composer takes it, attaches once, and an unreadable one is dropped", async () => {
  const { flushPendingAppshots } = await import("../src/root/useAppshotIntake.js");
  const delivery = { ok: true, app: "Preview", mimeType: "image/png", data: "QUJD", width: 3, height: 1, capturedAt: 0 };
  const pending = [{ id: "p1", delivery }, { id: "bad", delivery: { nonsense: true } }];
  const removed: string[] = [];
  let composerMounted = false;
  const attachedFiles: string[] = [];
  const flush = () => flushPendingAppshots({
    read: () => pending.filter((p) => !removed.includes(p.id)),
    deliver: (d, id) => {
      const outcome = handleAppshotDelivery(d, (file) => { if (!composerMounted) return false; attachedFiles.push(file.name); return true; });
      if (outcome.kind === "attached") removed.push(id);
      return outcome;
    },
    remove: (id) => void removed.push(id),
  });
  assert.equal(flush(), 0, "no composer yet (the app root mounted first): the capture stays pending");
  assert.deepEqual(removed, ["bad"], "only the unreadable entry is dropped");
  composerMounted = true; // the restored task's composer mounts later
  assert.equal(flush(), 1, "it attaches to the composer that mounts next");
  assert.equal(flush(), 0, "and only once");
  assert.equal(attachedFiles.length, 1);
});
