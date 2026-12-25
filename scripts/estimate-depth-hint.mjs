// Row 2630: estimates a depth map from an ordinary photo with the local depth hint, so the real
// engine acceptance run can condition Stable Diffusion on it. No network, no model, no writes
// outside the requested output path.
// Usage: node --import tsx scripts/estimate-depth-hint.mjs <photo> <out.png> [maxSide]
import { readFile, writeFile } from "node:fs/promises";
import { decodeBitmap, encodePngRgba, resizeBitmapBicubic } from "../apps/orvlet-cli/packages/adapters/src/image/bitmap-codec.ts";
import { estimateDepthHint } from "../packages/shared/src/image-depth-hint.ts";

const [input, output, rawSide] = process.argv.slice(2);
if (!input || !output) {
  console.error("usage: node --import tsx scripts/estimate-depth-hint.mjs <photo> <out.png> [maxSide]");
  process.exit(2);
}
const maxSide = Number(rawSide ?? 384);
let image = await decodeBitmap(await readFile(input));
const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
if (scale < 1) {
  image = resizeBitmapBicubic(image, Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
}
const { width, height } = image;
const hint = estimateDepthHint({ width, height, rgba: new Uint8Array(image.data) });
await writeFile(output, encodePngRgba(width, height, hint.rgba));
const gray = hint.gray;
let min = 1;
let max = 0;
let sum = 0;
for (const value of gray) {
  min = Math.min(min, value);
  max = Math.max(max, value);
  sum += value;
}
console.log(JSON.stringify({
  input,
  output,
  width,
  height,
  mean: Number((sum / gray.length).toFixed(4)),
  min: Number(min.toFixed(4)),
  max: Number(max.toFixed(4)),
}, null, 2));
