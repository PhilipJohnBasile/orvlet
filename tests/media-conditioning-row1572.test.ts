// Spatial and temporal conditioning contract (specs/media-conditioning-row1572.md): model-specific
// validation with exact refusals, ordered retained assets that verify by hash, and compliance
// measurement that tells an accepted control from an obeyed one.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildMediaConditioningManifest,
  localEngineImageProfile,
  validateMediaConditioning,
  type MediaConditioningAsset,
  type MediaConditioningProfile,
} from "../packages/shared/src/media-conditioning.ts";
import {
  grayFromRgb,
  measureFrameCompliance,
  measureMaskCompliance,
  measureStructureCompliance,
  unmeasuredCompliance,
  type GrayImage,
} from "../packages/shared/src/media-conditioning-compliance.ts";
import {
  retainMediaConditioning,
  verifyRetainedMediaConditioning,
} from "../packages/services/src/model-provider/mediaConditioningRetention.ts";

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
function asset(id: string, width = 512, height = 512, mediaType: MediaConditioningAsset["mediaType"] = "image/png"): MediaConditioningAsset {
  const bytes = Buffer.from(`${id}:${width}x${height}`);
  return { assetId: id, sha256: sha(bytes), mediaType, bytes: bytes.byteLength, width, height };
}

const LOCAL = localEngineImageProfile({
  modelId: "orvlet/sd15",
  family: "stable-diffusion",
  controlTypes: ["canny", "depth", "lineart"],
  editing: true,
});
const FLUX = localEngineImageProfile({ modelId: "orvlet/flux", family: "other", controlTypes: [], editing: false });
/** A video route as a provider's declared capability record; the numbers are test data. */
const VIDEO: MediaConditioningProfile = {
  profileId: "declared:test-video",
  modelId: "test-video",
  route: "external",
  output: "video",
  origin: "declared",
  variants: ["generate"],
  size: { minSide: 256, maxSide: 1920, multipleOf: 2, allowed: ["1280x720", "720x1280"] },
  maxDurationMs: 8000,
  maxControls: 3,
  spatialAssetsMatchOutput: false,
  controls: {
    "first-frame": { maxCount: 1, mediaTypes: ["image/png", "image/jpeg"] },
    "last-frame": { maxCount: 1, mediaTypes: ["image/png", "image/jpeg"], requires: ["first-frame"] },
    "subject-reference": { maxCount: 3, mediaTypes: ["image/png"], conflictsWith: ["last-frame"], weight: { min: 0, max: 1 } },
    motion: { maxCount: 1, presets: ["pan-left", "zoom-in"], weight: { min: 0, max: 1 } },
  },
};
const codes = (result: { issues: readonly { code: string }[] }): string[] => result.issues.map((issue) => issue.code);
const base = { variant: "generate", width: 512, height: 512 } as const;

test("a local canny condition validates and retains its ordered request", () => {
  const request = { ...base, profileId: LOCAL.profileId, controls: [{ kind: "edges", asset: asset("ref"), weight: 1 }] };
  const result = validateMediaConditioning(request, LOCAL);
  assert.equal(result.ok, true);
  const manifest = buildMediaConditioningManifest(result.request!, LOCAL);
  assert.deepEqual(manifest.assets.map((entry) => [entry.ordinal, entry.role, entry.weight]), [[0, "edges", 1]]);
});

test("local refusals: pose, two controls, size, strength, edit combination, FLUX", () => {
  const pose = validateMediaConditioning({ ...base, profileId: LOCAL.profileId, controls: [{ kind: "pose", asset: asset("p") }] }, LOCAL);
  assert.deepEqual(codes(pose), ["unsupported-control"]);
  const two = validateMediaConditioning(
    { ...base, profileId: LOCAL.profileId, controls: [{ kind: "edges", asset: asset("a") }, { kind: "depth", asset: asset("b") }] },
    LOCAL,
  );
  assert.ok(codes(two).includes("too-many-controls"));
  const size = validateMediaConditioning(
    { ...base, width: 500, profileId: LOCAL.profileId, controls: [{ kind: "edges", asset: asset("a", 500, 512) }] },
    LOCAL,
  );
  assert.deepEqual(codes(size), ["unsupported-size"]);
  const mismatch = validateMediaConditioning(
    { ...base, profileId: LOCAL.profileId, controls: [{ kind: "edges", asset: asset("a", 640, 512) }] },
    LOCAL,
  );
  assert.deepEqual(codes(mismatch), ["asset-dimension-mismatch"]);
  const weight = validateMediaConditioning(
    { ...base, profileId: LOCAL.profileId, controls: [{ kind: "edges", asset: asset("a"), weight: 5 }] },
    LOCAL,
  );
  assert.deepEqual(codes(weight), ["weight-out-of-range"]);
  const edit = validateMediaConditioning(
    { ...base, variant: "edit", profileId: LOCAL.profileId, source: asset("src"), controls: [{ kind: "edges", asset: asset("a") }] },
    LOCAL,
  );
  assert.deepEqual(codes(edit), ["control-variant-mismatch"]);
  const flux = validateMediaConditioning(
    { ...base, profileId: FLUX.profileId, controls: [{ kind: "edges", asset: asset("a") }] },
    FLUX,
  );
  assert.deepEqual(codes(flux), ["unsupported-control"]);
  assert.deepEqual(
    codes(validateMediaConditioning({ ...base, variant: "inpaint", profileId: FLUX.profileId, source: asset("s"), controls: [] }, FLUX)),
    ["unsupported-variant"],
  );
});

test("inpaint needs a source and takes a mask; generate refuses a source", () => {
  const ok = validateMediaConditioning(
    { ...base, variant: "inpaint", profileId: LOCAL.profileId, source: asset("s"), controls: [{ kind: "mask", asset: asset("m") }] },
    LOCAL,
  );
  assert.equal(ok.ok, true);
  assert.deepEqual(
    codes(validateMediaConditioning({ ...base, variant: "inpaint", profileId: LOCAL.profileId, controls: [{ kind: "mask", asset: asset("m") }] }, LOCAL)),
    ["missing-source"],
  );
  assert.deepEqual(
    codes(validateMediaConditioning({ ...base, profileId: LOCAL.profileId, source: asset("s"), controls: [] }, LOCAL)),
    ["unexpected-source"],
  );
});

test("a declared video route validates first/last frames, subject references and motion", () => {
  const request = {
    variant: "generate",
    profileId: VIDEO.profileId,
    width: 1280,
    height: 720,
    durationMs: 6000,
    controls: [
      { kind: "first-frame", asset: asset("f", 1280, 720), atMs: 0 },
      { kind: "last-frame", asset: asset("l", 1280, 720), atMs: 6000 },
      { kind: "motion", preset: "pan-left", weight: 0.5 },
    ],
  };
  const result = validateMediaConditioning(request, VIDEO);
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  const manifest = buildMediaConditioningManifest(result.request!, VIDEO);
  assert.deepEqual(manifest.assets.map((entry) => entry.role), ["first-frame", "last-frame", "motion"]);
  assert.deepEqual(manifest.assets.map((entry) => entry.ordinal), [0, 1, 2]);
});

test("video refusals: dimensions, duration, counts, requirements, conflicts, presets, positions", () => {
  const run = (patch: Record<string, unknown>, controls: unknown[]) =>
    validateMediaConditioning(
      { variant: "generate", profileId: VIDEO.profileId, width: 1280, height: 720, durationMs: 6000, ...patch, controls },
      VIDEO,
    );
  assert.deepEqual(codes(run({ width: 1000 }, [])), ["unsupported-size"]);
  assert.deepEqual(codes(run({ durationMs: 20_000 }, [])), ["unsupported-duration"]);
  assert.deepEqual(codes(run({ durationMs: undefined }, [])), ["unsupported-duration"]);
  assert.ok(codes(run({}, [{ kind: "last-frame", asset: asset("l", 1280, 720) }])).includes("missing-required-control"));
  const refs = [1, 2, 3, 4].map((n) => ({ kind: "subject-reference", asset: asset(`r${n}`) }));
  assert.ok(codes(run({}, refs)).includes("too-many-of-kind"));
  assert.ok(codes(run({}, refs.slice(0, 1).concat([{ kind: "first-frame", asset: asset("f") }, { kind: "last-frame", asset: asset("l") }])))
    .includes("conflicting-controls"));
  assert.deepEqual(codes(run({}, [{ kind: "motion", preset: "orbit" }])), ["unsupported-preset"]);
  assert.deepEqual(codes(run({}, [{ kind: "first-frame", asset: asset("f"), atMs: 9000 }])), ["position-out-of-range"]);
  assert.deepEqual(codes(run({}, [{ kind: "first-frame", asset: asset("f", 8, 8, "video/mp4") }])), ["unsupported-media-type"]);
  assert.deepEqual(codes(run({}, [{ kind: "audio", asset: asset("a", 1, 1, "audio/wav") }])), ["unsupported-control"]);
  const duplicate = run({}, [{ kind: "subject-reference", asset: asset("r") }, { kind: "subject-reference", asset: asset("r") }]);
  assert.deepEqual(codes(duplicate), ["duplicate-asset"]);
  assert.equal(validateMediaConditioning({ nonsense: true }, VIDEO).ok, false);
  assert.deepEqual(
    codes(validateMediaConditioning({ ...base, profileId: "other", controls: [] }, VIDEO)),
    ["unknown-profile"],
  );
});

function gray(width: number, height: number, pixel: (x: number, y: number) => number): GrayImage {
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) data[y * width + x] = pixel(x, y);
  return { width, height, data };
}

test("compliance separates an obeyed edge control from an ignored one", () => {
  const control = gray(64, 64, (x, y) => (x > 20 && x < 44 && y > 20 && y < 44 ? 255 : 0));
  const obeyed = gray(64, 64, (x, y) => (x > 21 && x < 45 && y > 20 && y < 44 ? 230 : 20));
  const ignored = gray(64, 64, (x) => (x % 2 === 0 ? 40 : 40));
  const pass = measureStructureCompliance("edges", control, obeyed, ignored);
  assert.equal(pass.compliance, "pass");
  assert.ok((pass.value ?? 0) > 0.8 && (pass.baseline ?? 1) < 0.1);
  const fail = measureStructureCompliance("edges", control, ignored, ignored);
  assert.equal(fail.compliance, "fail");
  assert.equal(fail.availability, "accepted");
});

test("compliance checks mask preservation and first/last frame fidelity", () => {
  const source = gray(32, 32, (x) => x * 6);
  const mask = gray(32, 32, (x, y) => (x >= 8 && x < 24 && y >= 8 && y < 24 ? 255 : 0));
  const good = gray(32, 32, (x, y) => (mask.data[y * 32 + x] === 255 ? 255 - x * 6 : x * 6));
  assert.equal(measureMaskCompliance(source, good, mask).compliance, "pass");
  const leaky = gray(32, 32, (x) => 255 - x * 6);
  assert.equal(measureMaskCompliance(source, leaky, mask).compliance, "fail");
  assert.equal(measureFrameCompliance("first-frame", source, source).compliance, "pass");
  assert.equal(measureFrameCompliance("last-frame", source, leaky).compliance, "fail");
  assert.equal(unmeasuredCompliance("pose").compliance, "not-measured");
  assert.equal(grayFromRgb(1, 1, new Uint8Array([255, 255, 255]), 3).data[0], 255);
});

test("retained assets are ordered, hash-checked and verified on reload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cond-"));
  const first = Buffer.from("first-bytes");
  const mask = Buffer.from("mask-bytes");
  const entry = (id: string, bytes: Buffer): MediaConditioningAsset => ({
    assetId: id, sha256: sha(bytes), mediaType: "image/png", bytes: bytes.byteLength, width: 512, height: 512,
  });
  const result = validateMediaConditioning(
    { ...base, variant: "inpaint", profileId: LOCAL.profileId, source: entry("src", first), controls: [{ kind: "mask", asset: entry("m", mask) }] },
    LOCAL,
  );
  assert.equal(result.ok, true);
  const manifest = buildMediaConditioningManifest(result.request!, LOCAL);
  const bytes = new Map([["src", first], ["m", mask]]);
  const retained = await retainMediaConditioning(dir, manifest, (id) => bytes.get(id));
  assert.equal(retained.files.length, 2);
  assert.match(retained.files[0]!, /^00-source-[0-9a-f]{12}\.png$/u);
  assert.match(retained.files[1]!, /^01-mask-[0-9a-f]{12}\.png$/u);
  const back = await verifyRetainedMediaConditioning(dir);
  assert.deepEqual(back.assets.map((a) => a.role), ["source", "mask"]);
  await writeFile(join(dir, retained.files[1]!), "tampered");
  await assert.rejects(verifyRetainedMediaConditioning(dir), /no longer matches/u);
  const wrong = await mkdtemp(join(tmpdir(), "cond-"));
  await assert.rejects(retainMediaConditioning(wrong, manifest, () => Buffer.from("other")), /does not match/u);
  assert.deepEqual(await readdir(wrong), []);
  assert.match(await readFile(retained.manifestPath, "utf8"), /orvlet.media-conditioning\/1/u);
});

// ── 2026-10-17: pose, the engine wiring (Images panel and GenerateImage), retention hardening ──
import {
  checkEngineImageConditioning,
  engineImageConditioningFacts,
  engineRequestSize,
} from "../packages/shared/src/media-conditioning-engine.ts";
import { measurePoseCompliance } from "../packages/shared/src/media-conditioning-compliance.ts";
import { admitImageConditioning } from "../packages/services/src/model-provider/agentImageGeneration.ts";

const SD_OPTIONS = {
  family: "sd15", familyName: "Stable Diffusion 1.5", nativeWidth: 512, nativeHeight: 512, sizeMultiple: 8, minSide: 256,
  maxSide: 1024, maxPixels: 1048576, maxImages: 4, defaultSteps: 20, maxSteps: 100, guidance: true, negativePrompt: true,
  editing: true, control: true,
};
const CATALOG = [
  { id: "orvlet/sd15", kind: "image", capabilities: ["images"], imageOptions: SD_OPTIONS },
  { id: "orvlet/flux", kind: "image", capabilities: ["images"], imageOptions: { ...SD_OPTIONS, family: "flux2", editing: false, control: false } },
  { id: "orvlet/control-pose", kind: "image-control", capabilities: ["image-control", "image-control-pose"] },
  { id: "orvlet/control-depth", kind: "image-control", capabilities: ["image-control", "image-control-depth"] },
];

function png(width: number, height: number): Buffer {
  // A PNG signature and IHDR are all pngDimensions reads.
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

test("engine facts come from the catalog; pose is offered only with a pose ControlNet and a ControlNet family", () => {
  const sd = engineImageConditioningFacts("orvlet/sd15", CATALOG);
  assert.deepEqual([...sd.controlTypes].sort(), ["depth", "pose"]);
  assert.equal(sd.family, "stable-diffusion");
  const flux = engineImageConditioningFacts("orvlet/flux", CATALOG);
  assert.deepEqual(flux.controlTypes, []);
  assert.deepEqual(engineRequestSize(undefined, "orvlet/sd15", CATALOG), { width: 512, height: 512 });
  const control = { assetId: "c", sha256: "a".repeat(64), mediaType: "image/png" as const, bytes: 33, width: 512, height: 512 };
  const pose = checkEngineImageConditioning({ facts: sd, width: 512, height: 512, control: { type: "pose", asset: control, scale: 1 } });
  assert.equal(pose.validation.ok, true);
  assert.deepEqual(pose.manifest?.assets.map((entry) => entry.role), ["pose"]);
  const canny = checkEngineImageConditioning({ facts: sd, width: 512, height: 512, control: { type: "canny", asset: control } });
  assert.deepEqual(codes(canny.validation), ["unsupported-control"]);
  const onFlux = checkEngineImageConditioning({ facts: flux, width: 512, height: 512, control: { type: "pose", asset: control } });
  assert.deepEqual(codes(onFlux.validation), ["unsupported-control"]);
  const mismatch = checkEngineImageConditioning({ facts: sd, width: 512, height: 512, control: { type: "pose", asset: { ...control, width: 640 } } });
  assert.deepEqual(codes(mismatch.validation), ["asset-dimension-mismatch"]);
});

test("GenerateImage and the Images panel admit through the contract and retain the ordered assets", async () => {
  const root = await mkdtemp(join(tmpdir(), "cond-admit-"));
  const conditioning = { catalog: async () => CATALOG, retainRoot: () => root };
  const control = png(512, 512).toString("base64");
  const refused = await admitImageConditioning(conditioning, "orvlet/sd15", { control: { png: control, type: "canny" } });
  assert.equal(refused.ok, false);
  assert.match(!refused.ok ? refused.message : "", /unsupported-control/u);
  const wrongSize = await admitImageConditioning(conditioning, "orvlet/sd15", { size: "768x512", control: { png: control, type: "pose" } });
  assert.match(!wrongSize.ok ? wrongSize.message : "", /asset-dimension-mismatch/u);
  const admitted = await admitImageConditioning(conditioning, "orvlet/sd15", { control: { png: control, type: "pose", scale: 0.8 } });
  assert.ok(admitted.ok && admitted.retain);
  const retained = await admitted.retain!();
  assert.equal(retained.profileId, "local:orvlet/sd15");
  const manifest = await verifyRetainedMediaConditioning(join(retained.manifestPath, ".."));
  assert.deepEqual(manifest.assets.map((entry) => [entry.ordinal, entry.role, entry.weight]), [[0, "pose", 0.8]]);
  assert.deepEqual(await admitImageConditioning(conditioning, "orvlet/sd15", {}), { ok: true });
});

test("a tampered or corrupt manifest is refused without reading outside the folder; malformed input has its own code", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cond-tamper-"));
  const bytes = Buffer.from("pose-bytes");
  const entry = { assetId: "p", sha256: sha(bytes), mediaType: "image/png" as const, bytes: bytes.byteLength, width: 512, height: 512 };
  const profile = localEngineImageProfile({ modelId: "orvlet/sd15", family: "stable-diffusion", controlTypes: ["pose"], editing: false });
  const result = validateMediaConditioning({ ...base, profileId: profile.profileId, controls: [{ kind: "pose", asset: entry }] }, profile);
  assert.equal(result.ok, true);
  const retained = await retainMediaConditioning(dir, buildMediaConditioningManifest(result.request!, profile), () => bytes);
  const manifest = JSON.parse(await readFile(retained.manifestPath, "utf8"));
  manifest.assets[0].file = "../outside.bin";
  await writeFile(retained.manifestPath, JSON.stringify(manifest));
  await assert.rejects(verifyRetainedMediaConditioning(dir), /outside the retained folder/u);
  await writeFile(retained.manifestPath, "{ not json");
  await assert.rejects(verifyRetainedMediaConditioning(dir), /cannot be read/u);
  assert.deepEqual(codes(validateMediaConditioning(null, profile)), ["malformed-request"]);
});

test("pose compliance: an independent estimator's joints against the control skeleton", () => {
  const expected = { neck: { x: 0.5, y: 0.2 }, leftWrist: { x: 0.2, y: 0.5 }, rightWrist: { x: 0.8, y: 0.5 }, leftAnkle: { x: 0.4, y: 0.95 }, rightAnkle: { x: 0.6, y: 0.95 } };
  const obeyed = { neck: { x: 0.52, y: 0.21 }, leftWrist: { x: 0.22, y: 0.52 }, rightWrist: { x: 0.79, y: 0.48 }, leftAnkle: { x: 0.41, y: 0.93 } };
  const ignored = { neck: { x: 0.5, y: 0.25 }, leftWrist: { x: 0.45, y: 0.6 }, rightWrist: { x: 0.55, y: 0.6 } };
  const pass = measurePoseCompliance(expected, obeyed, { width: 512, height: 512 }, "test estimator", ignored);
  assert.equal(pass.compliance, "pass");
  assert.equal(pass.value, 0.8);
  assert.equal(pass.baseline, 0.2);
  assert.equal(measurePoseCompliance(expected, null, { width: 512, height: 512 }, "test estimator").compliance, "fail");
  assert.equal(measurePoseCompliance(expected, ignored, { width: 512, height: 512 }, "test estimator").compliance, "fail");
});
