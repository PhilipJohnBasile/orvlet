// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Real-app acceptance for the local MLX image engine (rows 2692, 2603, 2628; specs/moss-image-route-row2692.md,
// specs/mlx-image-families-row2628.md). The source-built desktop app on a disposable home with one local media
// tool route per image family (scripts/media-tools/orvlet_mlx_image.py, MFLUX on MLX). Settings > Media > Create
// makes one image per family from a fixed prompt; MOSS-Image also runs with colorDepth=16 and ropeScaling.
// Families whose model folder is absent are recorded as skipped, never as passed.
//   ORVLET_TEST_OUT_DIR=<dir> ORVLET_MLX_PYTHON=<venv python> ORVLET_MODELS=<models dir> node --import tsx <this file>
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const output = process.env.ORVLET_TEST_OUT_DIR;
const PYTHON = process.env.ORVLET_MLX_PYTHON;
const MODELS = process.env.ORVLET_MODELS;
assert.ok(output && PYTHON && MODELS, "set ORVLET_TEST_OUT_DIR, ORVLET_MLX_PYTHON and ORVLET_MODELS");
await mkdir(output, { recursive: true });
const TOOL = resolve(import.meta.dirname, "../../scripts/media-tools/orvlet_mlx_image.py");
const PROMPT = "A red kettle on a wooden table beside a white cup, soft window light.";
const LONG_PROMPT = `A busy kitchen scene with a red kettle. ${Array.from({ length: 27 }, (_, i) => `On shelf ${i + 1} sits a small ceramic jar.`).join(" ")}`;
// Licence rule (AGENTS.md): FLUX.3 Image Klein, Krea 2 Turbo and FIBO 2 are gated on Hugging Face (the owner accepts each licence);
// their folders are the owner's own downloads of the original repositories, never a community re-upload.
const FIBO_CAPTION = JSON.stringify({
  short_description: "A red kettle on a wooden table beside a white cup in soft window light.",
  objects: [
    { description: "A glossy red enamel kettle with a black handle.", location: "center-left", relationship: "stands on the table" },
    { description: "A plain white porcelain cup on a saucer.", location: "center-right", relationship: "beside the kettle" },
  ],
  background_setting: "A calm kitchen with a window on the left.",
  lighting: { conditions: "soft daylight", direction: "from the left", shadows: "gentle" },
  aesthetics: { composition: "balanced", color_scheme: "red, white and warm brown", mood_atmosphere: "calm" },
  style_medium: "photograph",
  context: "A still-life photograph.",
});
const FAMILIES = [
  { id: "moss-long", family: "moss-image-sft", dir: "OpenMOSS-Team--MOSS-Image-SFT", label: "MOSS-Image SFT", steps: 12, options: "colorDepth=16, ropeScaling=ntk, ropeTrainedTokens=128", prompt: LONG_PROMPT },
  { id: "moss-image", family: "moss-image-sft", dir: "OpenMOSS-Team--MOSS-Image-SFT", label: "MOSS-Image SFT", steps: 12, options: "colorDepth=16, ropeScaling=ntk, ropeTrainedTokens=64" },
  { id: "flux3-klein", family: "flux3-image-klein", dir: "black-forest-labs--flux-3-image-klein", label: "FLUX.3 Image Klein", steps: 4, options: "" },
  { id: "z-image-turbo", family: "z-image-turbo", dir: "Tongyi-MAI--Z-Image-Turbo", label: "Z-Image Turbo", steps: 9, options: "" },
  { id: "krea2", family: "krea2", dir: "krea--Krea-2-Turbo", label: "Krea 2 Turbo", steps: 8, options: "" },
  { id: "iris-3b", family: "iris-3b", dir: "mflux-community--iris-3b-turbo-q4", label: "Iris-3B", steps: 8, options: "", saved: true },
  { id: "anima", family: "anima", dir: "circlestone-labs--Anima", label: "Anima", steps: 30, options: "" },
  // FIBO 2's original repository is gated by Bria's licence acceptance: only the owner can accept it. The folder is the owner's own
  // download (briaai/Fibo-2.0-dev); no community re-upload is used.
  { id: "fibo2", family: "fibo2", dir: "briaai--Fibo-2.0-dev", label: "FIBO 2", steps: 30, options: "", prompt: FIBO_CAPTION, json: true },
  { id: "ming-design", family: "ming-image-design", dir: "inclusionAI--Ming-Image-0.1-Design", label: "Ming-Image design", steps: 30, options: "" },
];
const active = FAMILIES.filter((f) => existsSync(join(MODELS, f.dir)) && (!process.env.ORVLET_FAMILIES || process.env.ORVLET_FAMILIES.split(",").includes(f.id)));
const report = { rows: [2692, 2603, 2628], startedAt: new Date().toISOString(), families: [], skipped: FAMILIES.filter((f) => !active.includes(f)).map((f) => f.id), errors: [] };

const model = await startFakeModel([{ text: ["Ready."] }]);
const fixture = await createAcpHome(model.port);
await mkdir(join(fixture.home, ".orvlet", "media-routes", "v1"), { recursive: true });
await writeFile(join(fixture.home, ".orvlet", "media-routes", "v1", "routes.json"), JSON.stringify({
  schema: 1,
  routes: active.map((f) => ({
    id: f.id, label: f.label, on: "local", command: [PYTHON, "-I", TOOL, "--family", f.family, "--model-dir", join(MODELS, f.dir), ...(f.saved ? [] : ["--quantize", "8"])],
    model: f.label, license: "see the model folder", modalities: { image: { maxCount: 1 } }, timeoutMinutes: 45,
    env: { HF_HUB_OFFLINE: "1", HF_HOME: join(MODELS, "..", "ModelCaches", "HuggingFace") },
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
  ({ app, page } = await launchDesktop(fixture, "Orvlet MLX image families acceptance"));
  page.setDefaultTimeout(60_000);
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "All settings", exact: true }).click();
  await page.getByTestId("settings-index-row-media").click();
  await page.getByTestId("media-tab-create").click();
  for (const f of active) {
    await page.getByRole("combobox", { name: "Media route", exact: true }).click();
    await page.getByRole("option", { name: new RegExp(f.label.replace(/[.()]/gu, "\\$&"), "u") }).first().click();
    await page.getByTestId("media-prompt").fill(f.prompt ?? PROMPT);
    await page.getByTestId("media-size").fill("512x512");
    await page.getByTestId("media-seed").fill("7");
    await page.getByTestId("media-steps").fill(String(f.steps));
    await page.getByTestId("media-model-options").fill(f.options);
    await page.getByTestId("media-submit").click();
    let job;
    await waitFor(async () => (job = (await jobsOnDisk()).find((j) => !known.has(j.jobId))), `${f.id} job on disk`, 60_000);
    known.add(job.jobId);
    const card = page.locator(`[data-testid="media-job"][data-job-id="${job.jobId}"]`);
    await waitFor(async () => ["succeeded", "failed"].includes(await card.getAttribute("data-job-state").catch(() => "")), `${f.id} job settled`, 2_400_000);
    await page.screenshot({ path: join(output, `${f.id}.png`) });
    const done = (await jobsOnDisk()).find((j) => j.jobId === job.jobId);
    const entry = { id: f.id, state: done.state, artifacts: (done.artifacts ?? []).map((a) => ({ path: String(a.path).replace(/^.*\/media-jobs\//u, "media-jobs/"), bytes: a.bytes })), message: done.message };
    report.families.push(entry);
    assert.equal(done.state, "succeeded", `${f.id}: ${done.message}`);
    const artifact = done.artifacts[0];
    const bytes = await readFile(join(fixture.workspace, artifact.path));
    entry.pngBitDepth = bytes[24];
    const provenance = JSON.parse(await readFile(join(fixture.workspace, artifact.provenancePath), "utf8"));
    const tool = provenance.tool ?? provenance.report ?? provenance;
    entry.metadata = JSON.parse(JSON.stringify(tool).replaceAll(MODELS, "<models>").replaceAll(fixture.home, "<home>"));
    if (f.id === "fibo2") {
      assert.ok((tool.captionKeys ?? []).includes("short_description") && tool.captionKeys.includes("objects"), "the JSON caption reached the model");
    }
    if (f.id === "moss-long") {
      assert.equal(entry.pngBitDepth, 16);
      assert.ok(tool.ropeScaling.promptTokens > 250, `long prompt: ${tool.ropeScaling.promptTokens} tokens`);
      assert.equal(tool.ropeScaling.mode, "ntk");
      assert.ok(tool.ropeScaling.baseScale > 1, "NTK scaling applied");
      assert.ok(Number(tool.longPromptGpuPath) > 250, "the long prompt used the GPU-path workaround");
      const sample = bytes.subarray(Math.floor(bytes.length / 2), Math.floor(bytes.length / 2) + 4000);
      assert.ok(new Set(sample).size > 20, "the image is not blank");
      entry.nonBlankBytes = new Set(sample).size;
    }
    if (f.id === "moss-image") {
      assert.equal(entry.pngBitDepth, 16, "colorDepth=16 gives a 16-bit PNG");
      assert.equal(tool.colorDepth, 16);
      assert.equal(tool.ropeScaling?.mode, "ntk");
    }
    assert.ok(entry.artifacts.length >= 1);
  }
  report.exitCode = await quitDesktop(app);
  app = undefined;
  report.passed = report.errors.length === 0 && report.families.length === active.length && active.length > 0;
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
