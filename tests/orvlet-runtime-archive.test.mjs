// Run with node --test tests/orvlet-runtime-archive.test.mjs
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  copyTargetPty,
  serverRuntimePackageNames,
  shouldCopyPackagePath,
} from "../scripts/orvlet-distribution/assets.mjs";
import { assertNativeFormat } from "../scripts/orvlet-distribution/build-tui-addon.mjs";

function header(target, executable = false) {
  const bytes = Buffer.alloc(64);
  if (target === "darwin-arm64") {
    bytes.writeUInt32LE(0xfeedfacf, 0);
    bytes.writeUInt32LE(0x0100000c, 4);
    bytes.writeUInt32LE(executable ? 2 : 8, 12);
  } else {
    bytes.write("7f454c46020101", "hex");
    bytes.writeUInt16LE(3, 16);
    bytes.writeUInt16LE(target === "linux-arm64" ? 183 : 62, 18);
  }
  return bytes;
}

test("the server stages external dependencies from its manifest and handles PTY targets separately", () => {
  const manifest = { dependencies: {
    "@orvlet/local": "workspace:*",
    "@lydell/node-pty-linux-x64": "1.2.0-beta.10",
    ws: "8",
    "some-external": "1.2.3",
  } };
  assert.deepEqual(serverRuntimePackageNames(manifest), ["ws", "some-external"]);
});

test("exclude locally built native binaries and nested installs while preserving portable dependencies", () => {
  const includes = (pkg, path) => shouldCopyPackagePath(pkg, "/input", join("/input", path));
  for (const file of ["build/Release/pty.node", "bin/darwin-arm64/pty.node", "prebuilds/unrelated/a.node"]) {
    assert.equal(includes("node-pty", file), false);
  }
  assert.equal(includes("ssh2", "lib/protocol/crypto/build/Release/sshcrypto.node"), false);
  assert.equal(includes("ssh2", "lib/protocol/crypto.js"), true);
  assert.equal(includes("node-pty", "LICENSE"), true);
  assert.equal(includes("ws", ".git/config"), false);
  assert.equal(includes("ws", "lib/node_modules/x/index.js"), false);
  assert.equal(includes("ws", "build/main.js"), true);
});

test("reject wrong architectures, file types and truncated headers before shipping", () => {
  const targets = ["darwin-arm64", "linux-arm64", "linux-x64"];
  for (const target of targets) {
    assertNativeFormat(header(target), target, "unsafe_pointer.node");
    for (const other of targets.filter((value) => value !== target)) {
      assert.throws(() => assertNativeFormat(header(other), target, "unsafe_pointer.node"), /Unexpected native format/u);
    }
    assert.throws(() => assertNativeFormat(header(target).subarray(0, 20), target, "pty.node"), /Unexpected native format/u);
    assert.throws(() => assertNativeFormat(header(target), target, "spawn-helper"), /Unexpected native format/u);
  }
  assert.throws(() => assertNativeFormat(header("darwin-arm64", true), "darwin-arm64", "pty.node"), /Unexpected/u);
  const linuxExe = header("linux-x64");
  linuxExe.writeUInt16LE(2, 16);
  assert.throws(() => assertNativeFormat(linuxExe, "linux-x64", "pty.node"), /Unexpected/u);
});

test("stage exactly the target PTY and executable helper, refusing absent or linked assets", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-target-pty-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, "staged");
  const target = "darwin-arm64";
  const source = join(dir, "prebuilds", target);
  const helper = join(source, "spawn-helper");
  await mkdir(source, { recursive: true });
  const copy = () => copyTargetPty(target, dir, output);
  await assert.rejects(copyTargetPty("darwin-x64", dir, output), /Unsupported/u);
  await assert.rejects(copy(), /Missing terminal asset pty\.node/u);
  await writeFile(join(source, "pty.node"), header(target));
  await assert.rejects(copy(), /Missing terminal asset spawn-helper/u);
  await writeFile(join(source, "other-binary"), header(target, true));
  await symlink("other-binary", helper);
  await assert.rejects(copy(), /Missing terminal asset spawn-helper/u);
  await rm(helper);
  await writeFile(helper, header(target, true), { mode: 0o644 });
  await copy();
  assert.deepEqual((await readdir(join(output, target))).sort(), ["pty.node", "spawn-helper"]);
  assert.equal((await stat(join(output, target, "spawn-helper"))).mode & 0o777, 0o755);
  assert.deepEqual(await readFile(join(output, target, "pty.node")), header(target));
  const other = "linux-x64";
  const linux = join(dir, "prebuilds", other);
  await mkdir(linux);
  await writeFile(join(linux, "pty.node"), header("linux-arm64"));
  await assert.rejects(copyTargetPty(other, dir, output), /Unexpected native format/u);
  await writeFile(join(linux, "pty.node"), header(other));
  await copyTargetPty(other, dir, output);
  assert.deepEqual(await readdir(join(output, other)), ["pty.node"]);
});
