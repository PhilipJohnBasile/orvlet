// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Real-app acceptance for the MLX vision and speech tool routes (rows 2635, 2991, 2415; specs/mlx-vision-tools-row2634.md).
// Source-built desktop app, disposable home. Settings > Media > Create:
//  - an RF-DETR route (orvlet_mlx_vision.py job) takes a project image and returns an overlay PNG with boxes, masks and labels;
//  - TTS routes (orvlet_mlx_audio.py job) turn a sentence into a WAV; the file is read back and its length checked.
//   ORVLET_TEST_OUT_DIR=<dir> ORVLET_MLX_PYTHON=<venv python> ORVLET_MODELS=<models dir> ORVLET_SCENE=<png> node --import tsx <this file>
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const output = process.env.ORVLET_TEST_OUT_DIR;
const PYTHON = process.env.ORVLET_MLX_PYTHON;
const MODELS = process.env.ORVLET_MODELS;
const SCENE = process.env.ORVLET_SCENE;
assert.ok(output && PYTHON && MODELS && SCENE, "set ORVLET_TEST_OUT_DIR, ORVLET_MLX_PYTHON, ORVLET_MODELS and ORVLET_SCENE");
await mkdir(output, { recursive: true });
const VISION = resolve(import.meta.dirname, "../../packages/desktop/native/train-worker/orvlet_mlx_vision.py");
const AUDIO = resolve(import.meta.dirname, "../../packages/desktop/native/train-worker/orvlet_mlx_audio.py");
const YUE_DIR = process.env.ORVLET_YUE_DIR;
const SENTENCE = "The quick brown fox jumps over the lazy dog near the quiet river.";
const YUE = resolve(import.meta.dirname, "../../scripts/media-tools/orvlet_yue2.py");
const PAGE = process.env.ORVLET_PAGE;
const CLIP = process.env.ORVLET_CLIP;
const GALLERY = process.env.ORVLET_GALLERY;
const SEARCHES = [["a photo of the sea with waves", "retrieval-ocean"], ["a snowy white landscape", "retrieval-snow"], ["a forest of green trees", "retrieval-forest"], ["a sunset with the sun low in the sky", "retrieval-sunset"]];
const CASES = [
  ...(GALLERY ? SEARCHES.map(([query, want], i) => ({ id: `embeddinggemma2-${i + 1}`, route: "embeddinggemma2", label: "EmbeddingGemma 2 image search", modality: "document", dir: "google--embeddinggemma-2", tool: VISION, args: ["job-search", "--images-dir", "@WORKSPACE@/gallery"], prompt: query, ext: ".md", want })) : []),
  ...(CLIP ? [
    { id: "lfm3-audio-stream", label: "LFM3-Audio streaming", modality: "document", dir: "LiquidAI--LFM3-Audio-2B-MLX-4bit", tool: AUDIO, args: ["job-listen"], reference: "clip.wav", prompt: "Transcribe the clip.", ext: ".md", expect: "quick brown fox" },
    { id: "lfm3-omni-stream", label: "LFM3-Omni streaming", modality: "document", dir: "LiquidAI--LFM3-Omni-2B-MLX-4bit", tool: AUDIO, args: ["job-listen"], reference: "clip.wav", prompt: "Transcribe the clip.", ext: ".md", expect: "quick brown fox" },
  ] : []),
  ...(PAGE ? [
    { id: "oxr", label: "OXR document parser", modality: "document", dir: "bxespinozar--OXR-1.0-mlx-8bit", tool: VISION, args: ["job-ocr"], reference: "page.png", prompt: "Convert this page to Markdown, keeping tables.", ext: ".md" },
    { id: "nemotron-parse", label: "Nemotron 3.5 Parse", modality: "document", dir: "geoHeil--Nemotron-3.5-Parse-MLX-4bit", tool: VISION, args: ["job-ocr"], reference: "page.png", prompt: "Parse this page.", ext: ".md" },
  ] : []),
  ...(YUE_DIR ? [{ id: "yue2", label: "YuE2 music", modality: "music", dir: "mlx-community--Qwen3-1.7B-4bit", tool: YUE, args: ["--yue-dir", YUE_DIR, "--models-dir", join(YUE_DIR, "models"), "--lyrics-model", join(MODELS, "mlx-community--Qwen3-1.7B-4bit")], model: false, prompt: "indie folk, acoustic guitar, warm female vocal, slow, English", duration: "30", options: "seconds=30, writeLyrics=true, seed=3", ext: ".wav" }] : []),
  { id: "voxcpm2", label: "VoxCPM2 speech", modality: "audio", dir: "mlx-community--VoxCPM2-4bit", tool: AUDIO, args: ["job"], prompt: SENTENCE, ext: ".wav" },
  { id: "rfdetr-seg", label: "RF-DETR segmentation", modality: "image", dir: "mlx-community--rfdetr-seg-small-fp32", tool: VISION, args: ["job", "--kind", "rfdetr"], reference: "scene.png", prompt: "objects", ext: ".png" },
  { id: "rfdetr-base", label: "RF-DETR detection", modality: "image", dir: "mlx-community--rfdetr-base-fp32", tool: VISION, args: ["job", "--kind", "rfdetr"], reference: "scene.png", prompt: "objects", ext: ".png" },
];
const active = CASES.filter((c) => existsSync(join(MODELS, c.dir)) && (!process.env.ORVLET_CASES || process.env.ORVLET_CASES.split(",").includes(c.id)));
const report = { rows: [2634, 2635, 2546, 2636, 2991, 2415, 2671], startedAt: new Date().toISOString(), cases: [], skipped: CASES.filter((c) => !active.includes(c)).map((c) => c.id), errors: [] };
const model = await startFakeModel([{ text: ["Ready."] }]);
const fixture = await createAcpHome(model.port);
await copyFile(SCENE, join(fixture.workspace, "scene.png"));
if (PAGE) await copyFile(PAGE, join(fixture.workspace, "page.png"));
if (CLIP) await copyFile(CLIP, join(fixture.workspace, "clip.wav"));
if (GALLERY) {
  await mkdir(join(fixture.workspace, "gallery"), { recursive: true });
  for (const name of await readdir(GALLERY)) if (name.startsWith("retrieval-") && name.endsWith(".png")) await copyFile(join(GALLERY, name), join(fixture.workspace, "gallery", name));
}
await mkdir(join(fixture.home, ".orvlet", "media-routes", "v1"), { recursive: true });
await writeFile(join(fixture.home, ".orvlet", "media-routes", "v1", "routes.json"), JSON.stringify({
  schema: 1,
  routes: active.filter((c, i) => active.findIndex((o) => (o.route ?? o.id) === (c.route ?? c.id)) === i).map((c) => ({
    id: c.route ?? c.id, label: c.label, on: "local", command: [PYTHON, "-I", c.tool, ...c.args.map((a) => a.replace("@WORKSPACE@", fixture.workspace)), ...(c.model === false ? [] : ["--model", join(MODELS, c.dir)])],
    model: c.label, license: "see the model folder", modalities: { [c.modality]: { maxCount: 1, acceptsInputAssets: Boolean(c.reference), ...(c.modality === "music" ? { minDurationSeconds: 10, maxDurationSeconds: 120 } : {}) } }, timeoutMinutes: 30,
    env: { HF_HUB_OFFLINE: "1" },
  })),
}));
await writeFile(join(fixture.home, ".orvlet", "v2", "setting.json"), JSON.stringify({
  chromiumHardwareAcceleration: false,
  settingsSyncFirstRunPromptHandled: true,
  lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
  recentProjects: [fixture.workspace],
}));
fixture.env = { ...fixture.env, ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" };
let app;
let page;
const jobsOnDisk = async () => {
  const dir = join(fixture.home, ".orvlet", "media-jobs", "v1");
  const names = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".json"));
  return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(dir, name), "utf8"))));
};
const known = new Set();
try {
  ({ app, page } = await launchDesktop(fixture, "Orvlet MLX vision and speech acceptance"));
  page.setDefaultTimeout(60_000);
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "All settings", exact: true }).click();
  await page.getByTestId("settings-index-row-media").click();
  await page.getByTestId("media-tab-create").click();
  for (const c of active) {
    await page.getByRole("combobox", { name: "Media route", exact: true }).click();
    await page.getByRole("option", { name: new RegExp(c.label.replace(/[.()]/gu, "\\$&"), "u") }).first().click();
    if (["audio", "image", "music", "document"].includes(c.modality)) {
      const kind = page.getByTestId("media-modality-select");
      if (await kind.count()) {
        await kind.click();
        await page.getByRole("option", { name: c.modality === "audio" ? /audio|sound|speech/iu : c.modality === "music" ? /music/iu : c.modality === "document" ? /document/iu : /image/iu }).first().click();
      }
    }
    await page.getByTestId("media-prompt").fill(c.prompt);
    if (c.duration) await page.getByTestId("media-duration").fill(c.duration);
    await page.getByTestId("media-model-options").fill(c.options ?? "");
    if (c.reference) await page.getByTestId("media-reference").fill(c.reference);
    await page.getByTestId("media-submit").click();
    let job;
    await waitFor(async () => (job = (await jobsOnDisk()).find((j) => !known.has(j.jobId))), `${c.id} job on disk`, 60_000);
    known.add(job.jobId);
    const card = page.locator(`[data-testid="media-job"][data-job-id="${job.jobId}"]`);
    await waitFor(async () => ["succeeded", "failed"].includes(await card.getAttribute("data-job-state").catch(() => "")), `${c.id} job settled`, 1_200_000);
    await page.screenshot({ path: join(output, `${c.id}.png`) });
    const done = (await jobsOnDisk()).find((j) => j.jobId === job.jobId);
    const entry = { id: c.id, state: done.state, message: done.message, artifacts: (done.artifacts ?? []).map((a) => ({ path: String(a.path).replace(/^.*\/media-jobs\//u, "media-jobs/"), bytes: a.bytes })) };
    report.cases.push(entry);
    assert.equal(done.state, "succeeded", `${c.id}: ${done.message}`);
    const artifact = done.artifacts[0];
    assert.ok(artifact.path.endsWith(c.ext), artifact.path);
    const bytes = await readFile(join(fixture.workspace, artifact.path));
    const provenance = JSON.parse(await readFile(join(fixture.workspace, artifact.provenancePath), "utf8"));
    const tool = provenance.tool ?? provenance.report ?? provenance;
    entry.metadata = JSON.parse(JSON.stringify(tool).replaceAll(MODELS, "<models>").replaceAll(fixture.home, "<home>"));
    if (c.want) {
      entry.markdown = bytes.toString("utf8");
      const rows = entry.markdown.split("\n").filter((l) => /^\| \d+ \|/u.test(l));
      assert.match(rows[0], new RegExp(c.want, "u"), `top-ranked image for "${c.prompt}": ${rows[0]}`);
      entry.top = rows[0];
      entry.dim = tool.dim;
      await writeFile(join(output, `${c.id}-ranking.md`), entry.markdown);
    } else if (c.ext === ".md" && c.expect) {
      entry.markdown = bytes.toString("utf8");
      assert.match(entry.markdown, new RegExp(c.expect, "iu"), "the streamed clip is transcribed");
      assert.ok((tool.chunks ?? []).length >= 5, "audio arrived in several chunks");
      assert.ok(tool.chunks.filter((x) => x.prefilledTokens > 0).length >= 5, "the model prefilled audio before the clip ended");
      assert.equal(tool.sameText, true, "streamed answer equals the whole-clip answer");
      await writeFile(join(output, `${c.id}-transcript.md`), entry.markdown);
    } else if (c.ext === ".md") {
      entry.markdown = bytes.toString("utf8");
      const order = ["Quarterly Report", "first quarter", "Region", "North", "South", "Results improved"].map((needle) => entry.markdown.indexOf(needle));
      entry.readingOrder = order;
      assert.ok(order.every((v) => v >= 0) && order.every((v, i) => i === 0 || v > order[i - 1]), `reading order ${order.join(",")}`);
      assert.match(entry.markdown, /\|\s*Region\s*\|\s*Units\s*\|\s*Revenue\s*\|/u, "table is a Markdown table");
      await writeFile(join(output, `${c.id}-page.md`), entry.markdown);
    } else if (c.ext === ".wav") {
      entry.wavSeconds = (bytes.length - 44) / (bytes.readUInt32LE(24) * 2 * bytes.readUInt16LE(22));
      assert.ok(entry.wavSeconds > 2, `audio is ${entry.wavSeconds} s`);
      assert.ok(tool.realTimeFactor > 0);
      if (c.id === "yue2") assert.ok(tool.lyrics && tool.lyricsWrittenBy, "lyrics were written by the local model");
    } else {
      assert.ok((tool.detections ?? []).length >= 2, "at least two objects are labelled");
      entry.labels = tool.detections.map((d) => d.label);
      assert.ok(entry.labels.includes("cat") && entry.labels.includes("dog"), entry.labels.join(","));
      await writeFile(join(output, `${c.id}-overlay.png`), bytes);
    }
  }
  report.exitCode = await quitDesktop(app);
  app = undefined;
  report.passed = report.errors.length === 0 && report.cases.length === active.length && active.length > 0;
} catch (error) {
  report.errors.push(String(error?.stack ?? error));
  process.exitCode = 1;
  if (page) await page.screenshot({ path: join(output, "failure.png") }).catch(() => undefined);
} finally {
  if (app) {
    try {
      process.kill(-app.process().pid, "SIGKILL");
    } catch {
      app.process().kill("SIGKILL");
    }
  }
  report.finishedAt = new Date().toISOString();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  await model.close();
  process.exit(process.exitCode ?? 0);
}
