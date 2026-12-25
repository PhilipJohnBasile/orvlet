// Run: pnpm exec tsx --test packages/services/test/exfatAppleDoubleLive.row3456.test.ts
// Row #3456 clause 3 against a REAL exFAT volume (hdiutil ExFAT disk image): macOS itself writes the `._*` AppleDouble
// sidecar when a file with extended attributes is copied there, and the weight-space loader must refuse it while loading
// the real shard. Skipped when hdiutil cannot create/mount an ExFAT image.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { filterModelWeightEntries } from "../src/model-foundry/tensorDeltaSync.js";
import { visitSafetensors } from "../src/weight-space/safetensorsCheckpoint.js";

function safetensorsBytes(): Buffer {
  const header = Buffer.from(JSON.stringify({ w: { dtype: "F32", shape: [2], data_offsets: [0, 8] } }), "utf8");
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(header.length));
  return Buffer.concat([len, header, Buffer.alloc(8)]);
}

test("row #3456: a real macOS-written ._ sidecar on exFAT is refused and the real shard still loads", { skip: process.platform !== "darwin" }, async (t) => {
  const work = mkdtempSync(join(tmpdir(), "orvlet-row3456-"));
  const image = join(work, "disk");
  const mount = join(work, "mnt");
  mkdirSync(mount);
  try {
    execFileSync("hdiutil", ["create", "-size", "16m", "-fs", "ExFAT", "-volname", "ORVTEST", "-type", "SPARSE", image], { stdio: "ignore" });
    execFileSync("hdiutil", ["attach", `${image}.sparseimage`, "-mountpoint", mount, "-nobrowse"], { stdio: "ignore" });
  } catch {
    rmSync(work, { recursive: true, force: true });
    t.skip("hdiutil could not create or mount an ExFAT image");
    return;
  }
  try {
    const source = join(work, "model.safetensors");
    writeFileSync(source, safetensorsBytes());
    execFileSync("xattr", ["-w", "com.apple.metadata:test", "x", source]);
    execFileSync("cp", ["-p", source, join(mount, "model.safetensors")]);
    const names = readdirSync(mount);
    assert.ok(names.includes("model.safetensors"), `shard copied: ${names.join(",")}`);
    const sidecar = names.find((n) => n.startsWith("._"));
    assert.ok(sidecar, `macOS wrote an AppleDouble sidecar on exFAT: ${names.join(",")}`);
    const split = filterModelWeightEntries(names);
    assert.deepEqual(split.ignoredAppleDouble, [sidecar]);
    assert.ok(split.accepted.includes("model.safetensors"));
    await assert.rejects(visitSafetensors(join(mount, sidecar!), async () => {}), /AppleDouble/u);
    const seen: string[] = [];
    await visitSafetensors(join(mount, "model.safetensors"), async (entry) => { seen.push(entry.name); });
    assert.deepEqual(seen, ["w"]);
  } finally {
    try { execFileSync("hdiutil", ["detach", mount, "-force"], { stdio: "ignore" }); } catch { /* already gone */ }
    rmSync(work, { recursive: true, force: true });
  }
});
