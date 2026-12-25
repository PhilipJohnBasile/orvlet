// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { readKittyGraphicsFile } from "../src/terminal/kittyGraphicsFile.js";

const root = mkdtempSync(join(tmpdir(), "orvlet-kitty-"));
const outside = mkdtempSync(join(process.env.HOME ?? "/Users", ".orvlet-kitty-outside-"));
after(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

test("a file in the temporary directory is read; one outside it is neither read nor deleted", async () => {
  const inside = join(root, "a.bin");
  writeFileSync(inside, "pixels");
  const ok = await readKittyGraphicsFile({ path: inside, medium: "f", offset: 0, size: 0 }, { allowedRoots: [root] });
  assert.deepEqual(ok, { ok: true, base64: Buffer.from("pixels").toString("base64") });
  assert.ok(existsSync(inside), "t=f never deletes");
  const secret = join(outside, "tty-graphics-protocol-secret");
  writeFileSync(secret, "secret");
  for (const medium of ["f", "t"] as const) {
    const refused = await readKittyGraphicsFile({ path: secret, medium, offset: 0, size: 0 }, { allowedRoots: [root] });
    assert.equal(refused.ok, false);
  }
  assert.ok(existsSync(secret), "a file outside the temporary directory is never deleted, even with the marker in its name");
});

test("a symbolic link out of the temporary directory, a relative path, a directory and a device are refused", async () => {
  const target = join(outside, "target.txt");
  writeFileSync(target, "x");
  const link = join(root, "link");
  symlinkSync(target, link);
  assert.equal((await readKittyGraphicsFile({ path: link, medium: "f", offset: 0, size: 0 }, { allowedRoots: [root] })).ok, false);
  assert.equal((await readKittyGraphicsFile({ path: "relative/path", medium: "f", offset: 0, size: 0 }, { allowedRoots: [root] })).ok, false);
  assert.equal((await readKittyGraphicsFile({ path: root, medium: "f", offset: 0, size: 0 }, { allowedRoots: [root] })).ok, false);
  assert.equal((await readKittyGraphicsFile({ path: "/dev/zero", medium: "f", offset: 0, size: 0 }, { allowedRoots: ["/dev"] })).ok, false);
  assert.equal((await readKittyGraphicsFile({ path: `${root}/../${outside.split("/").at(-1)}/target.txt`, medium: "f", offset: 0, size: 0 }, { allowedRoots: [root] })).ok, false);
  assert.ok(existsSync(target));
});

test("t=t deletes only a confined file whose name carries the protocol marker; size caps are enforced", async () => {
  const marked = join(root, "tty-graphics-protocol-1");
  writeFileSync(marked, "abc");
  assert.equal((await readKittyGraphicsFile({ path: marked, medium: "t", offset: 0, size: 0 }, { allowedRoots: [root] })).ok, true);
  assert.equal(existsSync(marked), false, "the temporary file was deleted after reading");
  const plain = join(root, "plain.bin");
  writeFileSync(plain, "abc");
  assert.equal((await readKittyGraphicsFile({ path: plain, medium: "t", offset: 0, size: 0 }, { allowedRoots: [root] })).ok, false);
  assert.ok(existsSync(plain), "an unmarked file is not deleted");
  const big = join(root, "big.bin");
  writeFileSync(big, Buffer.alloc(2048));
  assert.equal((await readKittyGraphicsFile({ path: big, medium: "f", offset: 0, size: 0 }, { allowedRoots: [root], maxBytes: 1024 })).ok, false);
  assert.equal((await readKittyGraphicsFile({ path: big, medium: "f", offset: 0, size: 2_000_000_000 }, { allowedRoots: [root], maxBytes: 1024 })).ok, false);
});
