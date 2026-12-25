import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkPackagedNodePty, resolvePackagedNodePtyPrebuildPath } from "../packages/desktop/scripts/node-pty-package-assets.mjs";

async function fixture(t, platformKey = "darwin-arm64") {
  const root = await mkdtemp(join(tmpdir(), "orvlet-pty-assets-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = { resourcesDir: join(root, "Test App", "Contents", "Resources"), platformKey };
  const binary = resolvePackagedNodePtyPrebuildPath(target);
  const helper = join(dirname(binary), "spawn-helper");
  await mkdir(dirname(helper), { recursive: true });
  await writeFile(binary, "native module");
  return { target, binary, helper, outside: join(root, "outside") };
}

const mode = async path => (await stat(path)).mode & 0o7777;

test("a 0644 helper fails verification, is prepared before signing and stays read-only afterward", async t => {
  const { target, helper } = await fixture(t);
  await writeFile(helper, "helper");
  await chmod(helper, 0o644);
  await assert.rejects(checkPackagedNodePty(target), /0755/u);
  assert.equal(await mode(helper), 0o644);
  await checkPackagedNodePty({ ...target, prepare: true });
  assert.equal(await mode(helper), 0o755);
  await checkPackagedNodePty(target);
  await chmod(helper, 0o775);
  await assert.rejects(checkPackagedNodePty(target), /0755/u);
  assert.equal(await mode(helper), 0o775);
});

test("a macOS package must contain both the regular module and the helper", async t => {
  const { target, helper, binary } = await fixture(t);
  await assert.rejects(checkPackagedNodePty({ ...target, prepare: true }), /spawn-helper/u);
  await writeFile(helper, "helper");
  await rm(binary);
  await assert.rejects(checkPackagedNodePty({ ...target, prepare: true }), /pty.node/u);
  await symlink(helper, binary);
  await assert.rejects(checkPackagedNodePty({ ...target, prepare: true }), /prebuild/u);
});

test("preparation refuses links and never changes files outside the package", async t => {
  const { target, helper, outside } = await fixture(t);
  await writeFile(outside, "untouched", { mode: 0o600 });
  for (const makeLink of [symlink, link]) {
    await makeLink(outside, helper);
    await assert.rejects(checkPackagedNodePty({ ...target, prepare: true }), /spawn-helper|ELOOP/u);
    assert.equal(await mode(outside), 0o600);
    await rm(helper);
  }
  await rename(outside, helper);
  await rename(dirname(helper), outside);
  await symlink(outside, dirname(helper));
  await assert.rejects(checkPackagedNodePty({ ...target, prepare: true }), /directory/u);
  assert.equal(await mode(helper), 0o600);
  await assert.rejects(checkPackagedNodePty({ ...target, platformKey: "../darwin-arm64", prepare: true }), /target/u);
});

test("other platforms still require the module and do not need a macOS helper", async t => {
  const { target, binary } = await fixture(t, "linux-x64");
  await checkPackagedNodePty({ ...target, prepare: true });
  await rm(binary);
  await assert.rejects(checkPackagedNodePty(target), /pty.node/u);
});
