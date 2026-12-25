// Row 2835 real-image check (specs/native-image-helper-row2835.md): runs the jimp adapter and the native helper on the
// same real photos with the same limits and reports timing, limit compliance, the dimensions rule and pixel difference.
// Usage: ORVLET_IMAGE_HELPER_PATH=.../orvlet-image pnpm exec tsx scripts/verify-native-image-helper.mts --dir <images> --out <json>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { decodeBitmap, resizeBitmapBicubic, type BitmapImage } from "../apps/orvlet-cli/packages/adapters/src/image/bitmap-codec.ts";
import {
  createImageProcessorAdapter,
  createJimpImageProcessorAdapter,
  removeBackgroundWithHelper,
  removeUniformBackground,
  resolveImageHelperPath,
} from "../apps/orvlet-cli/packages/adapters/src/image/index.ts";

const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const dir = flag("dir") ?? ".";
const helper = resolveImageHelperPath(process.env);
if (!helper) throw new Error("ORVLET_IMAGE_HELPER_PATH must name the built helper");
const jimpAdapter = createJimpImageProcessorAdapter();
const native = createImageProcessorAdapter();
const budget = { maxBase64Bytes: 5_000_000, maxRawBytes: 3_700_000, maxDimension: 2000 };
const b64 = (n: number) => Math.ceil(n / 3) * 4;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const runs = 5;

async function timed<T>(work: () => Promise<T>): Promise<{ value: T; ms: number[] }> {
  let value = await work();
  const ms: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    value = await work();
    ms.push(Math.round((performance.now() - start) * 100) / 100);
  }
  return { value, ms };
}

/** Mean absolute channel difference (0-255) and PSNR between two decoded images of equal size. */
function compare(a: BitmapImage, b: BitmapImage): { meanAbsDiff: number; psnr: number } {
  const x = a.data, y = b.data;
  let abs = 0, sq = 0, n = 0;
  for (let i = 0; i < x.length; i += 4) for (let c = 0; c < 3; c += 1) { const d = x[i + c]! - y[i + c]!; abs += Math.abs(d); sq += d * d; n += 1; }
  const mse = sq / n;
  return { meanAbsDiff: Math.round((abs / n) * 100) / 100, psnr: mse === 0 ? 99 : Math.round(10 * Math.log10((255 * 255) / mse) * 100) / 100 };
}

const compress: unknown[] = [];
const checks: string[] = [];
for (const [file, mediaType] of [["aerial.png", "image/png"], ["aerial.jpg", "image/jpeg"], ["sonoma.png", "image/png"], ["sonoma.jpg", "image/jpeg"]] as const) {
  const data = readFileSync(join(dir, file));
  const request = { data, mediaType, ...budget };
  const before = await timed(() => jimpAdapter.prepareForModel(request));
  const after = await timed(() => native.prepareForModel(request));
  const j = before.value, n = after.value;
  const decoded = await decodeBitmap(Buffer.from(n.data));
  const reference = await decodeBitmap(Buffer.from(j.data));
  const withinLimits = n.data.byteLength <= budget.maxRawBytes && b64(n.data.byteLength) <= budget.maxBase64Bytes && Math.max(decoded.width, decoded.height) <= budget.maxDimension;
  const sameDims = decoded.width === reference.width && decoded.height === reference.height;
  let quality: unknown = "dimensions differ";
  if (sameDims) quality = compare(decoded, reference);
  // Independent quality reference: the native result against the original downscaled by bicubic codec to the same size.
  const original = await decodeBitmap(data);
  const scaled = resizeBitmapBicubic(original, decoded.width, decoded.height);
  const vsOriginal = compare(decoded, scaled);
  const jimpVsOriginal = compare(reference, resizeBitmapBicubic(original, reference.width, reference.height));
  compress.push({
    file, inputBytes: data.length, inputSize: `${original.width}x${original.height}`,
    jimp: { ms: before.ms, median: median(before.ms), outputBytes: j.transformedSizeBytes, size: `${j.width}x${j.height}`, mediaType: j.mediaType, strategy: j.strategy },
    native: { ms: after.ms, median: median(after.ms), outputBytes: n.transformedSizeBytes, size: `${decoded.width}x${decoded.height}`, mediaType: n.mediaType, strategy: n.strategy },
    speedup: Math.round((median(before.ms) / median(after.ms)) * 100) / 100,
    withinLimits, sameDimensionsAsJimp: sameDims, nativeVsJimpOutput: quality, nativeVsDownscaledOriginal: vsOriginal, jimpVsDownscaledOriginal: jimpVsOriginal,
  });
  checks.push(`${file}: native within limits=${withinLimits}, same dims as jimp=${sameDims}`);
}

const background: unknown[] = [];
for (const file of ["Eagle.png", "Owl.png", "Parrot.png"]) {
  const data = new Uint8Array(readFileSync(join(dir, file)));
  const before = await timed(async () => { try { return await removeUniformBackground(data); } catch (e) { return (e as Error).name; } });
  const after = await timed(() => removeBackgroundWithHelper(data, helper));
  const out = after.value as Uint8Array | undefined;
  let transparentShare: number | undefined;
  let size: string | undefined;
  if (out) {
    const image = await decodeBitmap(Buffer.from(out));
    size = `${image.width}x${image.height}`;
    let t = 0;
    for (let i = 3; i < image.data.length; i += 4) if (image.data[i]! < 255) t += 1;
    transparentShare = Math.round((t / (image.width * image.height)) * 1000) / 1000;
  }
  background.push({ file, jimp: { ms: before.ms, median: median(before.ms), result: typeof before.value === "string" ? before.value : "png" }, native: { ms: after.ms, median: median(after.ms), producedPng: !!out, size, transparentShare } });
  checks.push(`${file}: vision produced PNG=${!!out} transparent share=${transparentShare}`);
}

const report = { schema: "orvlet.verify.native-image-helper/1", at: new Date().toISOString(), helper, runs, budget, compress, background, checks };
const out = flag("out");
if (out) { mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify(report, null, 2)); }
console.log(JSON.stringify(report, null, 2));
