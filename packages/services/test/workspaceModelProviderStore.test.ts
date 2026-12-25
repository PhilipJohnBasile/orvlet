// Row 3182: the Host-owned workspace provider file round-trips in a real temporary storage root.
// Run with: pnpm exec tsx --test packages/services/test/workspaceModelProviderStore.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWorkspaceModelProviderStore } from "../src/model-provider/workspaceModelProviderStore.ts";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-workspace-providers-"));
  return {
    dir,
    store: createWorkspaceModelProviderStore({ storageRoot: async () => dir }),
    file: join(dir, "workspace-providers.json"),
  };
}

test("a provider toggle is written for one workspace and read back", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  const before = await f.store.getView({ workspacePath: "/work/a" });
  assert.deepEqual(before.effective, { disabledProviders: [] });
  assert.equal(await readFile(f.file, "utf8").catch(() => null), null);

  const off = await f.store.setProviderEnabled({ workspacePath: "/work/a", providerId: "ollama", enabled: false });
  assert.deepEqual(off.effective, { disabledProviders: ["ollama"] });
  assert.equal(off.projectKey, "/work/a");
  assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")), {
    version: 1,
    projects: { "/work/a": { disabledProviders: ["ollama"] } },
  });

  const other = await f.store.getView({ workspacePath: "/work/b" });
  assert.deepEqual(other.effective, { disabledProviders: [] });
  const identity = await f.store.getView({ workspacePath: "/work/a", workspaceIdentity: " remote-a " });
  assert.deepEqual(identity.effective, { disabledProviders: [] });
});

test("the last provider back on deletes the entry and reset clears the project", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  await f.store.setProviderEnabled({ workspacePath: "/work/a", providerId: "ollama", enabled: false });
  const on = await f.store.setProviderEnabled({ workspacePath: "/work/a", providerId: "ollama", enabled: true });
  assert.deepEqual(on.effective, { disabledProviders: [] });
  assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")), { version: 1, projects: {} });

  await f.store.setProviderEnabled({ workspacePath: "/work/a", providerId: "ollama", enabled: false });
  await f.store.setProviderEnabled({ workspacePath: "/work/a", providerId: "openai", enabled: false });
  const reset = await f.store.reset({ workspacePath: "/work/a" });
  assert.deepEqual(reset.effective, { disabledProviders: [] });
  assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")), { version: 1, projects: {} });
});

test("an unreadable file is reported and never overwritten", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  await writeFile(f.file, "{not json", "utf8");
  const view = await f.store.getView({ workspacePath: "/work/a" });
  assert.equal(view.invalid, true);
  await assert.rejects(
    f.store.setProviderEnabled({ workspacePath: "/work/a", providerId: "ollama", enabled: false }),
    /could not be read/u,
  );
  assert.equal(await readFile(f.file, "utf8"), "{not json");
});
