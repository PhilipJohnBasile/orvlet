import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
// The desktop Local Host imports the shared implementation; the CLI reaches it through
// @orvlet/adapters/environments. Both must be the same code (specs/cloud-runner-environments-row944-v153.md).
import * as desktop from "../packages/shared/src/node/runner-environments/index.ts";
import * as cli from "../apps/orvlet-cli/packages/adapters/src/environments/index.ts";

const receipt = { identity: "ssh://runner-a/work", provisionedAt: "2026-10-03T00:00:00Z", exitCode: 0 };

test("the CLI and the desktop Host use one runner environment implementation", () => {
  for (const name of ["recordProvisionState", "readProvisionStates", "updateRunnerEnvironments", "runScriptOnRunner", "buildProvisionScript", "parseRunnerEnvironment"] as const) {
    assert.equal(typeof desktop[name], "function", name);
    assert.equal(cli[name], desktop[name], `${name} is the same function on both sides`);
  }
});
for (const [label, store] of [["desktop", desktop], ["CLI", cli]] as const) {
  test(`${label}: missing receipt state is empty and first receipt is private`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "runner-receipt-recovery-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "environments-state.json");
    assert.deepEqual(await store.readProvisionStates(path), {});
    await store.recordProvisionState(path, "first", receipt);
    assert.deepEqual(await store.readProvisionStates(path), { first: receipt });
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(dir), ["environments-state.json"]);
  });
  for (const invalid of ["{invalid private bytes", JSON.stringify({ prior: { ...receipt, exitCode: "wrong" } })]) {
    test(`${label}: invalid stored receipts refuse reads and writes without losing bytes`, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "runner-receipt-invalid-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const path = join(dir, "environments-state.json");
      await writeFile(path, invalid);
      await assert.rejects(store.readProvisionStates(path), /not valid/u);
      await assert.rejects(store.recordProvisionState(path, "next", receipt), /not valid/u);
      assert.equal(await readFile(path, "utf8"), invalid);
      assert.deepEqual(await readdir(dir), ["environments-state.json"]);
    });
  }
  test(`${label}: filesystem read errors remain errors`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "runner-receipt-io-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await assert.rejects(store.readProvisionStates(dir), { code: "EISDIR" });
  });
  test(`${label}: unknown receipt metadata survives another runner's publication`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "runner-receipt-metadata-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "environments-state.json");
    const prior = { ...receipt, future: { opaque: [1, "retained"] } };
    await writeFile(path, JSON.stringify({ prior }));
    await store.recordProvisionState(path, "next", { ...receipt, identity: "ssh://runner-b/work" });
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")).prior, prior);
  });
  test(`${label}: invalid incoming result preserves the existing state`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "runner-receipt-input-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "environments-state.json");
    const bytes = JSON.stringify({ prior: receipt });
    await writeFile(path, bytes);
    await assert.rejects(store.recordProvisionState(path, "next", { ...receipt, exitCode: NaN }));
    assert.equal(await readFile(path, "utf8"), bytes);
  });
}

test("concurrent CLI and desktop receipt publications retain every distinct runner identity", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "runner-receipt-concurrent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "environments-state.json");
  await writeFile(path, "{}");
  await Promise.all(Array.from({ length: 12 }, (_, index) => (index % 2 ? cli : desktop).recordProvisionState(
    path, `runner${index}`, { ...receipt, identity: `ssh://runner${index}/same-path` },
  )));
  const states = await desktop.readProvisionStates(path);
  assert.equal(Object.keys(states).length, 12);
  for (let index = 0; index < 12; index += 1) assert.equal(states[`runner${index}`]?.identity, `ssh://runner${index}/same-path`);
  assert.deepEqual(await readdir(dir), ["environments-state.json"]);
});
