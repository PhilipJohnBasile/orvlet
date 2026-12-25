// Opt-in, isolated desktop acceptance for an agent image edit (specs/orvlet-engine-image-editing.md):
// the source-built desktop app with its normal Local Host and Orvlet Engine, a scripted provider on
// 127.0.0.1 that asks GenerateImage to edit art/table.png inside art/table-mask.png, the approval
// answered once in the UI, and the edited PNG checked pixel by pixel against the source.
// Run: pnpm exec tsx tests/fixtures/generate-image-edit-desktop-acceptance.mjs <images folder> <model home>
//   <images folder> holds table.png (512×512) and table-mask.png; <model home> is a home whose
//   .cache/huggingface/hub holds a safetensors Stable Diffusion pipeline with a VAE encoder
//   (ORVLET_IMAGE_EDIT_MODEL, default segmind/tiny-sd). The model folder is cloned, never changed.
// Needs packages/desktop/out (pnpm build:no-runtime-assets), the agent bundle and an engine in
// packages/desktop/resources/orvlet-engine. One Electron instance, --use-mock-keychain.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile, copyFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { decodePng, pixelChanges } from "../support/png.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const exec = promisify(execFile);
const [images, modelHome] = process.argv.slice(2);
if (!images || !modelHome) throw new Error("Usage: generate-image-edit-desktop-acceptance.mjs <images folder> <model home>");
const modelId = process.env.ORVLET_IMAGE_EDIT_MODEL ?? "segmind/tiny-sd";
const inMask = (x, y) => x >= 160 && x < 352 && y >= 192 && y < 384;
const editInput = {
  prompt: "a shiny red apple on a wooden kitchen table, natural light",
  path: "art/table-apple.png",
  source_path: "art/table.png",
  mask_path: "art/table-mask.png",
  strength: 0.95,
  steps: 20,
  seed: 11,
};

const model = await startFakeModel([
  { toolCall: { id: "call_edit_table", name: "GenerateImage", arguments: editInput } },
  { text: ["I put a red apple on the table in art/table-apple.png."] },
]);
const fixture = await createAcpHome(model.port);
// Playwright owns the debugging connection; the dev build's fixed port 9229 may be taken.
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const output = process.env.ORVLET_IMAGE_EDIT_OUTPUT ?? join(fixture.home, "acceptance");
await mkdir(join(fixture.workspace, "art"), { recursive: true });
await mkdir(output, { recursive: true });
await copyFile(join(images, "table.png"), join(fixture.workspace, "art", "table.png"));
await copyFile(join(images, "table-mask.png"), join(fixture.workspace, "art", "table-mask.png"));
// The model's Hugging Face cache entry, cloned (APFS copy-on-write) into the scratch home.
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

const report = { directory: fixture.home, scope: "Source-built desktop, normal Local Host and Orvlet Engine, scripted provider, local image model", checks: [], passed: false };
const source = await readFile(join(fixture.workspace, "art", "table.png"));
const mask = await readFile(join(fixture.workspace, "art", "table-mask.png"));
let app, page;
const watchdog = setTimeout(() => { report.failure = "watchdog"; void writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2)).finally(() => process.exit(124)); }, 300_000);
try {
  ({ app, page } = await launchDesktop(fixture, "Orvlet image edit acceptance"));
  report.checks.push("desktop started");
  const composer = page.getByTestId("v4-composer-input");
  await composer.click();
  await composer.fill("Put a red apple on the table in art/table.png, only inside art/table-mask.png.");
  await page.getByTestId("v4-composer-send").click();
  report.checks.push("prompt sent");
  let approvals = 0;
  await waitFor(async () => {
    if (await approveOnceIfAsked(page)) approvals += 1;
    return (await page.getByText("I put a red apple on the table", { exact: false }).count()) > 0;
  }, "final answer", 240_000);
  report.approvals = approvals;
  report.checks.push("final answer shown");
  // What GenerateImage returned to the agent (the request after the tool call carries it).
  report.toolResult = (JSON.stringify(model.turnRequests.at(-1) ?? {}).match(/(Saved a [^"\\]*|GenerateImage (?:failed|is unavailable)[^"\\]*)/u) ?? [])[0];
  // The finished turn folds its work under "Worked for …"; open it to show the tool card.
  await page.getByText(/^Worked for /u).last().click();
  await waitFor(async () => page.locator('[data-testid="generate-image-before-after"] img').evaluateAll(
    (nodes) => nodes.length === 2 && nodes.every((node) => node.complete && node.naturalWidth > 0),
  ).catch(() => false), "edited image card with before and after", 60_000);
  report.checks.push("before/after card loaded");
  report.card = await page.getByTestId("generate-image-card").last().innerText();
  report.kindLabels = await page.locator(".tool-summary-kind-label").allInnerTexts();
  await page.getByTestId("generate-image-card").last().scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "desktop-image-edit.png") });

  const edited = await readFile(join(fixture.workspace, "art", "table-apple.png"));
  const before = decodePng(source), after = decodePng(edited);
  assert.equal(after.width, before.width);
  const changes = pixelChanges(before.rgb, after.rgb, before.width, inMask);
  report.pixels = changes;
  assert.equal(changes.outside, 0, "outside the mask the source is kept exactly");
  assert.ok(changes.inside > (192 * 192) / 2, "the masked area is repainted");
  assert.deepEqual(await readFile(join(fixture.workspace, "art", "table.png")), source, "the source is unchanged");
  assert.deepEqual(await readFile(join(fixture.workspace, "art", "table-mask.png")), mask, "the mask is unchanged");
  await copyFile(join(fixture.workspace, "art", "table-apple.png"), join(output, "table-apple.png"));
  // The provider saw GenerateImage's result for the edit.
  const toolResult = JSON.stringify(model.turnRequests.at(-1) ?? {});
  report.toolResultSeen = /Saved a 512×512 PNG to art\/table-apple\.png/u.test(toolResult);
  assert.ok(report.toolResultSeen, "the agent received the saved-image result");
  assert.ok(report.kindLabels.includes("Edited image"), `kind labels: ${report.kindLabels.join(", ")}`);
  assert.match(report.card, /Source art\/table\.png · mask art\/table-mask\.png \(white areas change\) · strength 0\.95/u);
  report.passed = true;
} catch (error) {
  report.failure = error instanceof Error ? error.stack : String(error);
  if (page) await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  clearTimeout(watchdog);
  if (app) report.exitCode = await quitDesktop(app).catch((error) => String(error));
  await model.close();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  if (process.env.ORVLET_IMAGE_EDIT_OUTPUT) await fixture.cleanup();
  console.log(JSON.stringify({ output, passed: report.passed, checks: report.checks, pixels: report.pixels, approvals: report.approvals, failure: report.failure }, null, 2));
}
process.exit(report.passed ? 0 : 1);
