// Opt-in, isolated desktop acceptance for the Images panel ControlNet controls (row 1282,
// specs/orvlet-engine-controlnet-row1282-v153.md): the source-built desktop app with its real Orvlet
// Engine, local SD 1.5 and lllyasviel v1.1 canny, depth and line-art ControlNets cloned (APFS) into a
// disposable home. The panel chooses each control image through Main's picker (the native dialog is
// answered by a stub in Main), generates unconditioned, canny, depth and line art (strength 0.5),
// refuses strength 5, and the results are checked against the panel note and the PNG files.
// <inputs dir> holds input-reference.png, input-depth.png and input-lineart.png as written by
// ControlNetRealGenerationAcceptanceRow1282Tests with ORVLET_ENGINE_TEST_CONTROLNET_OUTPUT set.
// Needs packages/desktop/out, the agent bundle and an engine in packages/desktop/resources/orvlet-engine.
// Run: pnpm exec tsx tests/fixtures/controlnet-panel-desktop-acceptance.mjs <models dir> <inputs dir> <output dir>
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { decodePng } from "../support/png.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const exec = promisify(execFile);
const [modelsDir, inputsDir, output] = process.argv.slice(2);
const BASE = "stable-diffusion-v1-5--stable-diffusion-v1-5";
const NETS = ["lllyasviel--control_v11p_sd15_canny", "lllyasviel--control_v11f1p_sd15_depth", "lllyasviel--control_v11p_sd15_lineart"];
const model = await startFakeModel([{ text: ["unused"] }]);
const fixture = await createAcpHome(model.port);
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
await mkdir(output, { recursive: true });
const models = join(fixture.home, ".orvlet", "models");
await mkdir(models, { recursive: true });
for (const name of [BASE, ...NETS]) await exec("/bin/cp", ["-cR", join(modelsDir, name), join(models, name)]);
const imagesFolder = join(fixture.home, ".orvlet", "engine", "images");
await writeFile(join(fixture.home, ".orvlet", "v2", "setting.json"), JSON.stringify({
  chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true,
  lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
  recentProjects: [fixture.workspace], orvletImageModel: `orvlet/${BASE}`,
}));
const report = { home: fixture.home, checks: [], passed: false };
const check = (label, extra) => { report.checks.push(extra ? { label, ...extra } : label); console.error(`[cn-panel] ${label}`); };
let app, page;
const watchdog = setTimeout(() => { report.failure = "watchdog"; void writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2)).finally(() => process.exit(124)); }, 900_000);

async function stubPicker(path) {
  await app.evaluate(({ dialog }, path) => {
    globalThis.__cnCalls ??= [];
    dialog.showOpenDialog = async (...args) => { globalThis.__cnCalls.push(args.at(-1)); return { canceled: false, filePaths: [path] }; };
  }, path);
}
async function generate(label, prompt) {
  const before = new Set(await readdir(imagesFolder).catch(() => []));
  await page.getByTestId("images-prompt").fill(prompt);
  await page.getByTestId("images-steps").fill("20");
  await page.getByTestId("images-seed").fill("4242");
  await page.getByTestId("images-generate").click();
  await waitFor(async () => {
    const note = await page.getByTestId("images-note").innerText().catch(() => "");
    return /Generated with/u.test(note) || (await page.getByTestId("images-error").count()) > 0;
  }, `${label} result`, 300_000);
  if (await page.getByTestId("images-error").count()) throw new Error(`${label}: ${await page.getByTestId("images-error").innerText()}`);
  const note = await page.getByTestId("images-note").innerText();
  const created = (await readdir(imagesFolder)).filter((name) => !before.has(name) && name.endsWith(".png"));
  assert.equal(created.length, 1, `${label}: one new image`);
  await page.screenshot({ path: join(output, `panel-${label}.png`) });
  return { note, file: created[0] };
}

try {
  ({ app, page } = await launchDesktop(fixture, "Orvlet ControlNet verify"));
  check("desktop started");
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Model library", exact: true }).click();
  await page.getByTestId("model-library-tab-images").click();
  await page.getByTestId("images-panel").waitFor({ timeout: 60_000 });
  await waitFor(async () => /3 in the Library/u.test(await page.getByTestId("images-control").innerText()), "3 ControlNets listed", 60_000);
  check("panel lists 3 local ControlNets");

  // Unconditioned baseline through the panel.
  const plain = await generate("unconditioned", "a stone garden wall with a round window and a door");
  assert.ok(!/conditioned by/u.test(plain.note));
  check("unconditioned generation", plain);

  // Canny from a reference image.
  await stubPicker(join(inputsDir, "input-reference.png"));
  await page.getByTestId("images-choose-control").click();
  await page.getByTestId("images-control-chosen").waitFor({ timeout: 30_000 });
  check("control image chosen via Main picker", { text: await page.getByTestId("images-control-chosen").innerText() });
  const canny = await generate("canny", "a stone garden wall with a round window and a door");
  assert.match(canny.note, /conditioned by orvlet\/lllyasviel--control_v11p_sd15_canny \(canny, strength 1\)/u);
  check("canny generation", canny);

  // Depth: choose the depth map, switch condition, pick the depth model explicitly.
  await stubPicker(join(inputsDir, "input-depth.png"));
  await page.getByTestId("images-choose-control").click();
  await waitFor(async () => /input-depth\.png/u.test(await page.getByTestId("images-control-chosen").innerText()), "depth chosen", 30_000);
  await page.getByTestId("images-control-type").click();
  await page.getByRole("option", { name: "Depth map" }).click();
  await page.getByTestId("images-control-model").click();
  await page.getByRole("option", { name: /control_v11f1p_sd15_depth/u }).click();
  const depth = await generate("depth", "a stone garden wall with a round window and a door");
  assert.match(depth.note, /conditioned by orvlet\/lllyasviel--control_v11f1p_sd15_depth \(depth, strength 1\)/u);
  check("depth generation", depth);

  // Line art with a strength of 0.5.
  await stubPicker(join(inputsDir, "input-lineart.png"));
  await page.getByTestId("images-choose-control").click();
  await waitFor(async () => /input-lineart\.png/u.test(await page.getByTestId("images-control-chosen").innerText()), "lineart chosen", 30_000);
  await page.getByTestId("images-control-type").click();
  await page.getByRole("option", { name: "Line art" }).click();
  await page.getByTestId("images-control-scale").fill("0.5");
  const lineart = await generate("lineart", "a stone garden wall with a round window and a door");
  assert.match(lineart.note, /conditioned by orvlet\/lllyasviel--control_v11p_sd15_lineart \(lineart, strength 0\.5\)/u);
  check("lineart generation", lineart);

  // Adversarial: out-of-range strength is refused in the panel.
  await page.getByTestId("images-control-scale").fill("5");
  await page.getByTestId("images-generate").click();
  await page.getByTestId("images-error").waitFor({ timeout: 10_000 });
  check("strength 5 refused", { error: await page.getByTestId("images-error").innerText() });

  const sizes = {};
  for (const [label, entry] of Object.entries({ plain, canny, depth, lineart })) {
    const png = decodePng(await readFile(join(imagesFolder, entry.file)));
    sizes[label] = `${png.width}x${png.height}`;
    await writeFile(join(output, `${label}.png`), await readFile(join(imagesFolder, entry.file)));
  }
  report.sizes = sizes;
  report.pickerCalls = await app.evaluate(() => (globalThis.__cnCalls ?? []).map((o) => ({ title: o?.title, filters: o?.filters })));
  report.passed = true;
} catch (error) {
  report.failure = error instanceof Error ? error.stack : String(error);
  if (page) await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  clearTimeout(watchdog);
  if (app) report.exitCode = await quitDesktop(app).catch((error) => String(error));
  await model.close();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  await fixture.cleanup();
  console.log(JSON.stringify(report, null, 2));
}
process.exit(report.passed ? 0 : 1);
