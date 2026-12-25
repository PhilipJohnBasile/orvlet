import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readKittyGraphicsFile } from "../src/terminal/kittyGraphicsFile.js";
import { visitSafetensors } from "../src/weight-space/safetensorsCheckpoint.js";

test("#3453 live wiring: readKittyGraphicsFile rejects ESC/C0 control bytes in graphics paths", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-kitty-sec-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bad = await readKittyGraphicsFile(
    { path: `${dir}/tty-graphics-protocol\x1b]52;c;evil\x07.png`, medium: "f", offset: 0, size: 0 },
    { allowedRoots: [dir] },
  );
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.match(bad.error, /absolute file path/i);
  }
});

test("#3456 live wiring: visitSafetensors refuses macOS exFAT AppleDouble ._* metadata files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-appledouble-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const appleDouble = join(dir, "._model-00001-of-00002.safetensors");
  await writeFile(appleDouble, Buffer.from([0x00, 0x05, 0x16, 0x07, 0x00, 0x02, 0x00, 0x00]));
  await assert.rejects(
    visitSafetensors(appleDouble, async () => {}),
    /AppleDouble/i,
  );

  // Also refuse model.safetensors.index.json referencing a ._*.safetensors AppleDouble shard.
  const realShard = join(dir, "model.safetensors");
  await writeFile(realShard, Buffer.alloc(16));
  await writeFile(
    join(dir, "model.safetensors.index.json"),
    JSON.stringify({ weight_map: { "embed.weight": "._model.safetensors" } }),
  );
  await assert.rejects(
    visitSafetensors(realShard, async () => {}),
    /Invalid safetensors shard name/i,
  );
});
