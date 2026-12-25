// Row 1262: validate animated-WebP muxing with real still WebP files from cwebp and webpmux.
// This checks valid image payloads and recovered frame pixels; the in-app Chromium canvas path is
// a separate Electron acceptance gate.
// Run: pnpm exec tsx --test tests/terminal-recording-webp-real-row1262.test.ts
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { muxAnimatedWebp } from "../packages/shared/src/animatedImageEncoders.js";

const TOOLS = ["cwebp", "webpmux", "dwebp"] as const;
const MISSING = TOOLS.filter((tool) => spawnSync(tool, ["-version"], { stdio: "ignore" }).error).join(", ");

test(
  "animated WebP mux preserves distinct frames from real still WebP payloads",
  { skip: MISSING ? `missing local WebP tools: ${MISSING}` : false },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "orvlet-row1262-webp-"));
    try {
      const pixels = [
        Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]),
        Buffer.from([0, 0, 0, 255, 255, 0, 0, 255, 255, 255, 255, 0]),
      ];
      const stills: Uint8Array[] = [];
      for (let index = 0; index < pixels.length; index += 1) {
        const ppm = join(directory, `frame-${index + 1}.ppm`);
        const still = join(directory, `frame-${index + 1}.webp`);
        await writeFile(ppm, Buffer.concat([Buffer.from("P6\n2 2\n255\n"), pixels[index]!]));
        execFileSync("cwebp", ["-quiet", ppm, "-o", still]);
        stills.push(new Uint8Array(await readFile(still)));
      }

      const animation = muxAnimatedWebp(stills.map((bytes) => ({ bytes, delayMs: 100 })));
      const output = join(directory, "animation.webp");
      await writeFile(output, animation);
      const info = execFileSync("webpmux", ["-info", output], { encoding: "utf8" });
      assert.match(info, /Canvas size: 2 x 2/u, info);
      assert.match(info, /Number of frames: 2/u, info);
      assert.equal((info.match(/\s+100\s+/gu) ?? []).length, 2, info);

      const decoded: Buffer[] = [];
      for (const number of [1, 2]) {
        const frame = join(directory, `extracted-${number}.webp`);
        const ppm = join(directory, `decoded-${number}.ppm`);
        execFileSync("webpmux", ["-get", "frame", String(number), output, "-o", frame]);
        execFileSync("dwebp", ["-quiet", "-ppm", frame, "-o", ppm]);
        decoded.push(await readFile(ppm));
      }
      assert.notDeepEqual(decoded[0], decoded[1], "the muxed animation retains distinct frame pixels");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
