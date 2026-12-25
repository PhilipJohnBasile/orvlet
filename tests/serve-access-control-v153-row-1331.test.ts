import assert from "node:assert/strict";
import { chmod, copyFile, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AccessStore } from "../apps/orvlet-cli/packages/cli/src/serve/access-store.ts";
import { ServeAccessControl, requireFeature } from "../apps/orvlet-cli/packages/cli/src/serve/access-policy.ts";
import { ServeApiError } from "../apps/orvlet-cli/packages/cli/src/serve/errors.ts";

test("RBAC initialization, migration, deletion, restoration, and corruption keep the SQLite policy fail-closed", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "orvlet-rbac-row-1331-"));
  try {
    const store = new AccessStore(stateDir);
    const deviceId = "device-row-1331";
    const markerPath = `${store.path}.required`;
    const backupPath = join(stateDir, "access.db.backup");

    assert.deepEqual(
      await new ServeAccessControl(store.path).resolve(deviceId),
      { kind: "device" },
      "a never-created database leaves device roles in force",
    );

    await store.addUser("alice", "user");
    await store.linkDevice(deviceId, "alice");
    const linked = await new ServeAccessControl(store.path).resolve(deviceId);
    assert.equal(linked.kind, "user");
    assert.throws(() => requireFeature(linked, "runs.start"), /groups do not allow runs\.start/u);
    assert.equal((await stat(markerPath)).mode & 0o777, 0o600);

    // An existing database from before this marker is migrated before its policy is returned.
    await rm(markerPath);
    const migrated = await new ServeAccessControl(store.path).resolve(deviceId);
    assert.equal(migrated.kind, "user");
    assert.equal((await stat(markerPath)).mode & 0o777, 0o600);

    await copyFile(store.path, backupPath);
    await rm(store.path);
    await assert.rejects(
      new ServeAccessControl(store.path).resolve(deviceId),
      (error: unknown) => error instanceof ServeApiError && error.code === "unavailable" && error.httpStatus === 503,
    );

    await copyFile(backupPath, store.path);
    await chmod(store.path, 0o600);
    const restored = await new ServeAccessControl(store.path).resolve(deviceId);
    assert.equal(restored.kind, "user", "a restored database keeps the saved device link and role");

    await writeFile(store.path, "not a SQLite database");
    await assert.rejects(
      new ServeAccessControl(store.path).resolve(deviceId),
      (error: unknown) => error instanceof ServeApiError && error.code === "unavailable" && error.httpStatus === 503,
    );
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});
