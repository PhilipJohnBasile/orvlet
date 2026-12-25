// Opt-in, isolated desktop acceptance for the Images panel canvas (row 1283;
// specs/orvlet-engine-images.md, "Images panel"): the source-built desktop app with its real Orvlet
// Engine and a local Stable Diffusion model. A seeded gallery image is opened in the canvas, a brush
// stroke is painted with the mouse and filled; the result is exported through Save…, reopened in the
// canvas, extended to the right and outpainted; after a restart the gallery still lists both results
// and the outpainted image opens in the canvas again. Every output is checked pixel by pixel.
// Run: pnpm exec tsx tests/fixtures/image-canvas-desktop-acceptance.mjs <model home>
//   <model home> holds .cache/huggingface/hub with a safetensors Stable Diffusion pipeline that has a
//   VAE encoder (ORVLET_IMAGE_EDIT_MODEL, default segmind/tiny-sd); it is cloned, never changed.
// Needs packages/desktop/out, the agent bundle and an engine in packages/desktop/resources/orvlet-engine.
// One Electron instance at a time, --use-mock-keychain; Save… is answered by a stubbed save dialog.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { decodePng, encodePng } from "../support/png.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const exec = promisify(execFile);
const [modelHome] = process.argv.slice(2);
if (!modelHome) throw new Error("Usage: image-canvas-desktop-acceptance.mjs <model home>");
const modelId = process.env.ORVLET_IMAGE_EDIT_MODEL ?? "segmind/tiny-sd";
const SEED_ID = "image-20261010-120000-0123abcd.png";
// The painted band: rows 224–288, columns 128–384 of the 512×512 seed, brush 48 px.
const STROKE = { y0: 232, y1: 280, x0: 152, x1: 360, brush: 48 };
const near = (x, y) => x >= STROKE.x0 - 40 && x <= STROKE.x1 + 40 && y >= STROKE.y0 - 40 && y <= STROKE.y1 + 40;
const core = (x, y) => x >= STROKE.x0 && x <= STROKE.x1 && y >= STROKE.y0 && y <= STROKE.y1;

const model = await startFakeModel([{ text: ["unused"] }]);
const fixture = await createAcpHome(model.port);
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const output = process.env.ORVLET_IMAGE_CANVAS_OUTPUT ?? join(fixture.home, "acceptance");
await mkdir(output, { recursive: true });
const imagesFolder = join(fixture.home, ".orvlet", "engine", "images");
await mkdir(imagesFolder, { recursive: true });
// A checkered "table" picture as the gallery image to edit.
const seedPng = encodePng(512, (x, y) => ((x >> 5) + (y >> 5)) % 2 ? [181, 132, 84] : [140, 98, 60]);
await writeFile(join(imagesFolder, SEED_ID), seedPng);
const repository = `models--${modelId.replace("/", "--")}`;
await mkdir(join(fixture.home, ".cache", "huggingface", "hub"), { recursive: true });
await exec("/bin/cp", ["-cR", join(modelHome, ".cache", "huggingface", "hub", repository), join(fixture.home, ".cache", "huggingface", "hub", repository)]);
await writeFile(
  join(fixture.home, ".orvlet", "v2", "setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
    orvletImageModel: modelId,
  }),
);
const exportPath = join(fixture.home, "exported-fill.png");

const report = { directory: fixture.home, scope: "Source-built desktop, real Orvlet Engine, local image model, mouse-painted mask", checks: [], passed: false };
const check = (label) => { report.checks.push(label); console.error(`[canvas] ${label}`); };
let app, page;
const watchdog = setTimeout(() => { report.failure = "watchdog"; void writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2)).finally(() => process.exit(124)); }, 600_000);

async function openImages() {
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Model library", exact: true }).click();
  await page.getByTestId("model-library-tab-images").click();
  await page.getByTestId("images-gallery").waitFor({ timeout: 30_000 });
}
async function galleryIds() {
  return page.locator('[data-testid="images-gallery-card"]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-image-id")));
}
async function openCanvas(id) {
  await page.locator(`[data-testid="images-gallery-card"][data-image-id="${id}"] [data-testid="images-gallery-edit"]`).click();
  await page.getByTestId("image-canvas").waitFor({ timeout: 30_000 });
}
async function canvasSize() {
  return page.getByTestId("image-canvas").getAttribute("data-size");
}
async function fillAndWait(fields) {
  await page.getByTestId("image-canvas-prompt").fill(fields.prompt);
  await page.getByTestId("image-canvas-strength").fill(String(fields.strength));
  await page.getByTestId("image-canvas-steps").fill(String(fields.steps));
  await page.getByTestId("image-canvas-seed").fill(String(fields.seed));
  const before = new Set(await readdir(imagesFolder));
  await page.getByTestId("image-canvas-fill").click();
  await waitFor(async () => (await page.getByTestId("image-canvas-result").count()) > 0
    || (await page.getByTestId("image-canvas-error").count()) > 0, "fill result", 240_000);
  if (await page.getByTestId("image-canvas-error").count()) throw new Error(`Fill failed: ${await page.getByTestId("image-canvas-error").innerText()}`);
  await waitFor(() => page.locator('[data-testid="image-canvas-after"]').evaluate((node) => node.complete && node.naturalWidth > 0).catch(() => false), "after preview", 30_000);
  const created = (await readdir(imagesFolder)).filter((name) => !before.has(name));
  assert.equal(created.length, 1, `one new image: ${created.join(", ")}`);
  return { id: created[0], status: await page.getByTestId("image-canvas-status").innerText() };
}

try {
  ({ app, page } = await launchDesktop(fixture, "Orvlet image canvas acceptance"));
  check("desktop started");
  await openImages();
  assert.deepEqual(await galleryIds(), [SEED_ID]);
  await openCanvas(SEED_ID);
  assert.equal(await canvasSize(), "512×512");
  check("seed image open in the canvas");

  // Paint the band with real mouse drags on the canvas (brush 48 px in image pixels).
  await page.getByTestId("image-canvas-brush-size").evaluate((node, value) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(node, String(value));
    node.dispatchEvent(new Event("input", { bubbles: true }));
  }, STROKE.brush);
  const box = await page.getByTestId("image-canvas").boundingBox();
  assert.ok(box && box.width > 100, "canvas laid out");
  const toScreen = (x, y) => [box.x + (x / 512) * box.width, box.y + (y / 512) * box.height];
  for (let y = STROKE.y0; y <= STROKE.y1; y += 16) {
    await page.mouse.move(...toScreen(STROKE.x0, y));
    await page.mouse.down();
    for (let x = STROKE.x0; x <= STROKE.x1; x += 16) await page.mouse.move(...toScreen(x, y));
    await page.mouse.up();
  }
  await page.screenshot({ path: join(output, "canvas-painted.png") });
  check("mask painted with the mouse");

  const first = await fillAndWait({ prompt: "a shiny red apple on a wooden table", strength: 0.95, steps: 20, seed: 11 });
  report.fill = first;
  await page.screenshot({ path: join(output, "canvas-fill-result.png") });
  const seed = decodePng(seedPng);
  const filledPng = await readFile(join(imagesFolder, first.id));
  const filled = decodePng(filledPng);
  assert.equal(filled.width, 512);
  assert.equal(filled.height, 512);
  let outside = 0, inside = 0, coreCount = 0;
  for (let y = 0; y < 512; y += 1) for (let x = 0; x < 512; x += 1) {
    const offset = (y * 512 + x) * 3;
    const same = seed.rgb[offset] === filled.rgb[offset] && seed.rgb[offset + 1] === filled.rgb[offset + 1] && seed.rgb[offset + 2] === filled.rgb[offset + 2];
    if (!near(x, y) && !same) outside += 1;
    if (core(x, y)) { coreCount += 1; if (!same) inside += 1; }
  }
  report.fillPixels = { changedFarOutsideStroke: outside, changedInsideStrokeCore: inside, strokeCore: coreCount };
  assert.equal(outside, 0, "pixels away from the painted band are kept exactly");
  assert.ok(inside > coreCount / 2, "the painted band is regenerated");
  assert.deepEqual(await readFile(join(imagesFolder, SEED_ID)), seedPng, "the source image is unchanged");
  check("masked fill: band regenerated, everything else kept exactly");

  // Export through Save… (the native dialog answered with a fixed path).
  await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }); }, exportPath);
  await page.getByTestId("image-canvas-save").click();
  await waitFor(async () => /Saved to /u.test(await page.getByTestId("image-canvas-status").innerText()), "saved status", 15_000);
  assert.deepEqual(await readFile(exportPath), filledPng, "the export is the filled image");
  check("filled image exported through Save…");

  // Reopen the result in the canvas and outpaint 128 px to the right with no brush strokes.
  await page.getByTestId("image-canvas-edit-result").click();
  await page.getByTestId("image-canvas").waitFor({ timeout: 30_000 });
  await page.getByTestId("image-canvas-extend-right").click();
  await page.getByRole("option", { name: "128 px" }).click();
  await waitFor(async () => (await canvasSize()) === "640×512", "extended canvas", 10_000);
  await page.screenshot({ path: join(output, "canvas-outpaint.png") });
  const second = await fillAndWait({ prompt: "the wooden table continues to the right", strength: 1, steps: 20, seed: 12 });
  report.outpaint = second;
  await page.screenshot({ path: join(output, "canvas-outpaint-result.png") });
  const extended = decodePng(await readFile(join(imagesFolder, second.id)));
  assert.equal(extended.width, 640);
  assert.equal(extended.height, 512);
  let keptChanged = 0, marginChanged = 0, marginSeed = 0;
  for (let y = 0; y < 512; y += 1) for (let x = 0; x < 640; x += 1) {
    const offset = (y * 640 + x) * 3;
    if (x < 512) {
      const from = (y * 512 + x) * 3;
      if (filled.rgb[from] !== extended.rgb[offset] || filled.rgb[from + 1] !== extended.rgb[offset + 1] || filled.rgb[from + 2] !== extended.rgb[offset + 2]) keptChanged += 1;
    } else {
      // Changed from the edge-repeated seed the canvas sent for the margin.
      const edge = (y * 512 + 511) * 3;
      if (filled.rgb[edge] !== extended.rgb[offset] || filled.rgb[edge + 1] !== extended.rgb[offset + 1] || filled.rgb[edge + 2] !== extended.rgb[offset + 2]) marginChanged += 1;
      marginSeed += 1;
    }
  }
  report.outpaintPixels = { changedInOriginalArea: keptChanged, changedInMargin: marginChanged, margin: marginSeed };
  assert.equal(keptChanged, 0, "the original 512×512 area is kept exactly");
  assert.ok(marginChanged > marginSeed / 2, "the new margin is painted");
  check("outpaint: 640×512, original kept exactly, margin generated");

  // Restart: the results are still in the gallery and reopen in the canvas.
  report.exitCode = await quitDesktop(app);
  app = undefined;
  ({ app, page } = await launchDesktop(fixture, "Orvlet image canvas acceptance"));
  await openImages();
  const ids = await galleryIds();
  report.galleryAfterRestart = ids;
  for (const id of [SEED_ID, first.id, second.id]) assert.ok(ids.includes(id), `${id} listed after restart`);
  await openCanvas(second.id);
  assert.equal(await canvasSize(), "640×512");
  await page.screenshot({ path: join(output, "canvas-reopened.png") });
  check("after restart the outpainted image reopens in the canvas");
  report.passed = true;
} catch (error) {
  report.failure = error instanceof Error ? error.stack : String(error);
  if (page) await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  clearTimeout(watchdog);
  if (app) report.finalExitCode = await quitDesktop(app).catch((error) => String(error));
  await model.close();
  for (const name of await readdir(imagesFolder).catch(() => [])) {
    if (name.endsWith(".png")) await writeFile(join(output, name), await readFile(join(imagesFolder, name)));
  }
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  if (process.env.ORVLET_IMAGE_CANVAS_OUTPUT) await fixture.cleanup();
  console.log(JSON.stringify({ output, passed: report.passed, checks: report.checks, fillPixels: report.fillPixels, outpaintPixels: report.outpaintPixels, failure: report.failure }, null, 2));
}
process.exit(report.passed ? 0 : 1);
