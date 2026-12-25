import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { link, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readBackgroundActivityRequest, watchBackgroundActivityRequests } from "../src/main/backgroundActivityRequests.js";

test("Main projects only an explicit preset and ID from a bounded private file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-background-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "environment-preferences.json");
  const id = randomUUID();
  const profile = "performance";
  const data = { backgroundActivityRequestId: id, backgroundActivity: { profile }, extra: "private" };
  assert.equal(await readBackgroundActivityRequest(dir), null);
  assert.equal(await readBackgroundActivityRequest(path), null);
  for (const bad of ["{", "null", JSON.stringify({ backgroundActivity: { profile } }),
    JSON.stringify({ ...data, backgroundActivity: { profile: "custom" } }),
    JSON.stringify({ ...data, backgroundActivityRequestId: "untrusted" }),
    JSON.stringify({ ...data, extra: "x".repeat(128 * 1024) })]) {
    await writeFile(path, bad);
    assert.equal(await readBackgroundActivityRequest(path), null);
  }
  await writeFile(path, JSON.stringify(data));
  assert.deepEqual(await readBackgroundActivityRequest(path), { id, profile });
  if (process.platform !== "win32") {
    const alias = join(dir, "alias");
    await symlink(path, alias);
    assert.equal(await readBackgroundActivityRequest(alias), null);
    await link(path, join(dir, "link"));
    assert.equal(await readBackgroundActivityRequest(path), null);
  }
});

test("atomic preference replacements keep notifying until disposal", { timeout: 12_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-activity-watch-"));
  const path = join(dir, "environment-preferences.json");
  let onChange = () => {};
  const dispose = watchBackgroundActivityRequests(path, () => onChange());
  t.after(async () => {
    dispose();
    await rm(dir, { recursive: true, force: true });
  });
  for (const profile of ["performance", "battery-saver"]) {
    const id = randomUUID();
    const seen = new Promise<void>((resolve) => {
      onChange = () => {
        void readBackgroundActivityRequest(path).then((request) => {
          if (request?.id === id && request.profile === profile) resolve();
        });
      };
    });
    await writeFile(path + ".tmp", JSON.stringify({ backgroundActivityRequestId: id, backgroundActivity: { profile } }));
    await rename(path + ".tmp", path);
    await seen;
  }
});
