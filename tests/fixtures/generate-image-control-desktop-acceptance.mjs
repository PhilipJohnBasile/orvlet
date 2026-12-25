// Opt-in, isolated desktop acceptance for an agent ControlNet generation (row 1282,
// specs/orvlet-engine-controlnet-row1282-v153.md): the source-built desktop app with its normal Local
// Host and real Orvlet Engine, local SD 1.5 and the lllyasviel v1.1 canny ControlNet cloned (APFS)
// into a disposable home, and a scripted provider on 127.0.0.1 that asks GenerateImage twice in one
// turn: once unconditioned and once with control_path art/wall-reference.png and control_type canny.
// Every permission prompt is recorded and answered once (Allow once) in the UI. The saved PNGs are checked for
// size and for how many of the reference's edges they reproduce, against the unconditioned image.
// The provider is scripted: this exercises the real agent runtime, tool permissions, Host routing and
// engine, not a language model's decision to call the tool.
// <inputs dir> holds input-reference.png as written by ControlNetRealGenerationAcceptanceRow1282Tests
// with ORVLET_ENGINE_TEST_CONTROLNET_OUTPUT set.
// Needs packages/desktop/out, the agent bundle and an engine in packages/desktop/resources/orvlet-engine.
// Run: pnpm exec tsx tests/fixtures/generate-image-control-desktop-acceptance.mjs <models dir> <inputs dir> <output dir>
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { decodePng } from "../support/png.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const exec = promisify(execFile);
const [modelsDir, inputsDir, output] = process.argv.slice(2);
if (!modelsDir || !inputsDir || !output) throw new Error("Usage: generate-image-control-desktop-acceptance.mjs <models dir> <inputs dir> <output dir>");
const BASE = "stable-diffusion-v1-5--stable-diffusion-v1-5";
const CANNY = "lllyasviel--control_v11p_sd15_canny";
const prompt = "a stone garden wall with a round window and a door";
const plainInput = { prompt, path: "art/wall-plain.png", steps: 20, seed: 4242 };
const controlInput = {
  prompt,
  path: "art/wall-canny.png",
  steps: 20,
  seed: 4242,
  control_path: "art/wall-reference.png",
  control_type: "canny",
};

const model = await startFakeModel([
  { toolCall: { id: "call_plain", name: "GenerateImage", arguments: plainInput } },
  { toolCall: { id: "call_canny", name: "GenerateImage", arguments: controlInput } },
  { text: ["Both walls are saved: art/wall-plain.png and art/wall-canny.png."] },
]);
const fixture = await createAcpHome(model.port);
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
await mkdir(output, { recursive: true });
await mkdir(join(fixture.workspace, "art"), { recursive: true });
await copyFile(join(inputsDir, "input-reference.png"), join(fixture.workspace, "art", "wall-reference.png"));
const models = join(fixture.home, ".orvlet", "models");
await mkdir(models, { recursive: true });
for (const name of [BASE, CANNY]) await exec("/bin/cp", ["-cR", join(modelsDir, name), join(models, name)]);
await writeFile(join(fixture.home, ".orvlet", "v2", "setting.json"), JSON.stringify({
  chromiumHardwareAcceleration: false,
  settingsSyncFirstRunPromptHandled: true,
  lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
  recentProjects: [fixture.workspace],
  orvletImageModel: `orvlet/${BASE}`,
}));

/** Sobel edge magnitude, thresholded at the top `fraction` of pixels. */
function edges({ width, height, rgb }, fraction = 0.1) {
  const gray = new Float32Array(width * height);
  for (let i = 0; i < width * height; i += 1) gray[i] = 0.299 * rgb[i * 3] + 0.587 * rgb[i * 3 + 1] + 0.114 * rgb[i * 3 + 2];
  const magnitude = new Float32Array(width * height);
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const at = (dx, dy) => gray[(y + dy) * width + x + dx];
      const gx = at(1, -1) + 2 * at(1, 0) + at(1, 1) - at(-1, -1) - 2 * at(-1, 0) - at(-1, 1);
      const gy = at(-1, 1) + 2 * at(0, 1) + at(1, 1) - at(-1, -1) - 2 * at(0, -1) - at(1, -1);
      magnitude[y * width + x] = Math.hypot(gx, gy);
    }
  }
  const sorted = Float32Array.from(magnitude).sort();
  const threshold = Math.max(sorted[Math.floor(sorted.length * (1 - fraction))], 1e-3);
  return magnitude.map((value) => (value >= threshold ? 1 : 0));
}

/** Share of the reference's edge pixels with a generated edge within `radius` pixels. */
function edgeRecall(reference, generated, width, height, radius = 3) {
  let hit = 0, total = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!reference[y * width + x]) continue;
      total += 1;
      search: for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          const nx = x + dx, ny = y + dy;
          if (nx >= 0 && ny >= 0 && nx < width && ny < height && generated[ny * width + nx]) { hit += 1; break search; }
        }
      }
    }
  }
  return total ? hit / total : 0;
}

const report = { home: fixture.home, scope: "Source-built desktop, normal Local Host and Orvlet Engine, scripted provider, local SD 1.5 + canny ControlNet", checks: [], prompts: [], passed: false };
const reference = await readFile(join(fixture.workspace, "art", "wall-reference.png"));
let app, page;
const watchdog = setTimeout(() => { report.failure = "watchdog"; void writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2)).finally(() => process.exit(124)); }, 900_000);
try {
  ({ app, page } = await launchDesktop(fixture, "Orvlet ControlNet agent acceptance"));
  report.checks.push("desktop started");
  const composer = page.getByTestId("v4-composer-input");
  await composer.click();
  await composer.fill("Draw the wall twice: once freely, once following the edges of art/wall-reference.png.");
  await page.getByTestId("v4-composer-send").click();
  report.checks.push("prompt sent");
  await waitFor(async () => {
    const panel = page.getByTestId("permission-panel");
    if (await panel.locator('[data-permission-option-kind="allowOnce"]').count()) {
      // The panel stays up while the answer is delivered; record each permission request once.
      const text = (await panel.innerText().catch(() => "")).replace(/\s+/gu, " ");
      const id = text.match(/permission:perm_[\w-]+/u)?.[0] ?? text.slice(0, 200);
      if (!report.prompts.some((entry) => entry.id === id)) report.prompts.push({ id, text: text.slice(0, 1200) });
      await approveOnceIfAsked(page);
    }
    return (await page.getByText("Both walls are saved", { exact: false }).count()) > 0;
  }, "final answer", 600_000);
  report.checks.push("final answer shown");
  const requests = model.turnRequests.map((request) => JSON.stringify(request));
  report.toolResults = [...new Set(requests.flatMap((text) => text.match(/(Saved a [^"\\]*|GenerateImage (?:failed|is unavailable)[^"\\]*)/gu) ?? []))];
  assert.ok(report.toolResults.some((text) => /Saved a 512×512 PNG to art\/wall-plain\.png/u.test(text)), "plain result");
  const controlled = report.toolResults.find((text) => /art\/wall-canny\.png/u.test(text)) ?? "";
  assert.match(controlled, /Saved a 512×512 PNG to art\/wall-canny\.png .*canny ControlNet orvlet\/lllyasviel--control_v11p_sd15_canny at scale 1/u);
  report.checks.push("agent received the ControlNet result");
  // Which prompts appear depends on the session's permission mode and rules: the GenerateImage
  // approval lists control_path, and a separate Read prompt appears only when a Read rule asks (the
  // executor tests cover that rule). True when any recorded prompt names the control image.
  report.controlImagePrompted = report.prompts.some((entry) => /wall-reference\.png/u.test(entry.text));

  await page.getByText(/^Worked for /u).last().click().catch(() => {});
  await page.screenshot({ path: join(output, "desktop-controlnet-agent.png") });

  const plain = decodePng(await readFile(join(fixture.workspace, "art", "wall-plain.png")));
  const canny = decodePng(await readFile(join(fixture.workspace, "art", "wall-canny.png")));
  const ref = decodePng(reference);
  assert.equal(`${canny.width}x${canny.height}`, "512x512");
  assert.equal(`${ref.width}x${ref.height}`, "512x512");
  const referenceEdges = edges(ref, 0.05);
  report.edgeRecall = {
    canny: edgeRecall(referenceEdges, edges(canny), 512, 512),
    unconditioned: edgeRecall(referenceEdges, edges(plain), 512, 512),
  };
  assert.ok(report.edgeRecall.canny > report.edgeRecall.unconditioned + 0.15, `edge recall ${JSON.stringify(report.edgeRecall)}`);
  report.checks.push("canny output follows the reference edges more than the unconditioned one");
  assert.deepEqual(await readFile(join(fixture.workspace, "art", "wall-reference.png")), reference, "the control image is unchanged");
  for (const name of ["wall-plain.png", "wall-canny.png", "wall-reference.png"]) await copyFile(join(fixture.workspace, "art", name), join(output, name));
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
