// Real Electron, Local Host and attachment flow. The helper uses the cached native VLM when enabled.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { deflateSync } from "node:zlib";
import { launchDesktop, root } from "./desktop-session.mjs";
import { startNativeVision } from "./vision-assist-native.mjs";

const directory = await mkdtemp(join(tmpdir(), "orvlet-vision-acceptance-"));
const report = { directory, checks: [], calls: [], passed: false };
let native, desktop;
function crc32(buffer) { let crc = -1; for (const byte of buffer) { crc ^= byte; for (let b = 0; b < 8; b++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); } return (crc ^ -1) >>> 0; }
function chunk(name, data) { const type = Buffer.from(name), out = Buffer.alloc(data.length + 12); out.writeUInt32BE(data.length); type.copy(out, 4); data.copy(out, 8); out.writeUInt32BE(crc32(Buffer.concat([type, data])), data.length + 8); return out; }
const header = Buffer.alloc(13); header.writeUInt32BE(192, 0); header.writeUInt32BE(192, 4); header[8] = 8; header[9] = 2;
const pixels = Buffer.alloc(192 * (192 * 3 + 1));
for (let y = 0; y < 192; y++) for (let x = 0; x < 192; x++) {
  const at = y * 577 + 1 + x * 3; const inside = x >= 32 && x < 160 && y >= 32 && y < 160;
  pixels[at] = 255; pixels[at + 1] = inside ? 0 : 255; pixels[at + 2] = inside ? 0 : 255;
}
const imagePath = join(directory, "visual-fixture.png");
await writeFile(imagePath, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]));
let rejectPrimary = process.env.ORVLET_VISION_REJECTION === "1";
let helperFailure = false;
const server = createServer(async (request, response) => {
  try {
    const chunks = []; for await (const part of request) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    const hasImage = JSON.stringify(body.messages).includes('"image_url"');
    const helper = body.model === "fixture-vision";
    const actualTurn = body.tools?.length > 0;
    report.calls.push({ model: body.model, hasImage, tools: body.tools?.length ?? 0, maxTokens: body.max_tokens, helper, actualTurn });
    if ((rejectPrimary && !helper && hasImage) || (helper && helperFailure)) {
      response.writeHead(400, { "content-type": "application/json" }); response.end(JSON.stringify({ error: { message: "Model does not support images", type: "invalid_request_error" } })); return;
    }
    let text;
    if (helper) {
      assert.equal(hasImage, true); assert.equal(body.tools?.length ?? 0, 0);
      const result = native ? await native.generate(body) : { choices: [{ message: { content: "A red square is centered on a white background." } }] };
      text = result.choices[0].message.content;
      assert.match(text, /red/i, "real helper must identify the fixture's red color");
      assert.match(text, /square/i, "real helper must identify the fixture's geometry");
      assert.doesNotMatch(text, /flag|United Kingdom|black/i, "do not accept an invented flag or absent black outline");
      report.description = text;
    } else if (actualTurn) {
      const prompt = JSON.stringify(body.messages);
      assert.equal(hasImage, false, "text-only primary receives no raw images");
      if (!helperFailure) {
        assert.match(prompt, /visual description from local helper/); assert.match(prompt, /red/i);
        text = "The local image description identifies a red square on a white background.";
      } else {
        assert.match(prompt, /contents are unknown/); text = "I could not read the new image. Please choose an available vision model.";
      }
    } else text = "Image review";
    const base = { id: "vision-fixture", created: 1, model: body.model };
    response.writeHead(200, { "content-type": body.stream ? "text/event-stream" : "application/json" });
    if (body.stream) {
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 } })}\n\n`);
      response.end("data: [DONE]\n\n");
    } else response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 } }));
  } catch (error) { report.error = String(error); response.writeHead(500); response.end("Acceptance failed"); }
});
server.listen(0, "127.0.0.1"); await once(server, "listening");
try {
  if (process.env.ORVLET_VISION_NATIVE === "1") { native = await startNativeVision(root, directory); report.native = native.evidence; }
  desktop = await launchDesktop({ modelPort: server.address().port, executablePath: process.env.ORVLET_PACKAGED_EXECUTABLE, name: "vision acceptance", extraEnv: { ORVLET_DESKTOP_BACKGROUND_ACCEPTANCE: "1", ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: "1" }, beforeLaunch: async (fixture) => {
    const path = join(fixture.home, ".orvlet/v2/provider_config.json");
    const data = JSON.parse(await readFile(path, "utf8"));
    data.config.providerConfigRules.providerRules[0].config.personalModelIds.push("fixture-vision");
    data.config.modelConfigRules.providerModelRules.push(...["fixture-model", "fixture-vision"].map((modelId) => ({ providerId: "fixture", modelId, config: { properties: { contextWindow: 8192, inputFormat: { supportsImage: modelId === "fixture-vision" || rejectPrimary, supportsPdf: false, supportsVideo: false } } } })));
    await writeFile(path, JSON.stringify(data));
  } });
  const page = desktop.page;
  await page.locator('input[type="file"]').first().setInputFiles(imagePath);
  await page.getByTestId("v4-composer-input").fill("Describe the attached image.");
  await page.getByTestId("v4-composer-send").click();
  await page.getByText("The local image description identifies a red square on a white background.", { exact: true }).waitFor({ timeout: 60_000 });
  await page.getByText("Local vision · fixture-vision described 1 image for this model.", { exact: true }).waitFor();
  assert.equal(report.calls.filter((call) => call.helper).length, 1);
  report.checks.push("Attachment reaches the local vision helper with no tools; text-only primary receives the actual description; compact notice names the helper");
  await page.screenshot({ path: join(directory, "image-description-notice.png") });
  await delay(400);
  await page.getByTestId("v4-composer-input").fill("Describe that image again.");
  await page.getByTestId("v4-composer-send").click();
  await page.getByText("The local image description identifies a red square on a white background.", { exact: true }).nth(1).waitFor({ timeout: 45_000 });
  assert.equal(report.calls.filter((call) => call.helper).length, 1);
  report.checks.push("Follow-up reuses the same description with no second vision inference");
  if (rejectPrimary) { assert.equal(report.calls.filter((call) => !call.helper && call.hasImage).length, 1); report.checks.push("Incorrect native-image declaration recovers exactly once through the helper"); }
  await page.screenshot({ path: join(directory, "vision-assist.png") });
  report.passed = true;
} finally {
  if (desktop) { report.pageErrors = desktop.pageErrors; await desktop.close(); }
  if (native) await native.stop();
  server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
  await writeFile(join(directory, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ directory, passed: report.passed, checks: report.checks, error: report.error }));
}
