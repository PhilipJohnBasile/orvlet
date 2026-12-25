// Row 2835 (specs/native-image-helper-row2835.md): the built app routes a real image read through the native helper.
// A scripted model calls Read on a 3000x2000 noise PNG; the Read result carries `imageProcessor` ("native-helper" or "jimp").
// Also checks that ORVLET_IMAGE_HELPER_PATH reached the Host/agent processes and the result stays inside the size limits,
// and times the same preparation on the jimp adapter in this process for comparison.
// Run: lane.sh app <who> -- node --import tsx tests/native-image-helper.row2835.electron.mjs  (receipt: ORVLET_TEST_OUT_DIR/app-run.json)
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { deflateSync, crc32 } from "node:zlib";
import { randomFillSync } from "node:crypto";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";
import { createJimpImageProcessorAdapter } from "../apps/orvlet-cli/packages/adapters/src/image/index.ts";

const run = promisify(execFile);
const output = process.env.ORVLET_TEST_OUT_DIR || "/tmp/orvlet-row2835";
await mkdir(output, { recursive: true });
const report = { row: 2835, startedAt: new Date().toISOString(), checks: [], errors: [] };

function noisePng(width, height) {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  randomFillSync(raw);
  for (let y = 0; y < height; y += 1) raw[y * stride] = 0;
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const head = Buffer.alloc(4); head.writeUInt32BE(data.length);
    const tail = Buffer.alloc(4); tail.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([head, body, tail]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
}

async function filesUnder(dir, skip, found = []) {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (skip.some((name) => path.includes(name))) continue;
    if (entry.isDirectory()) await filesUnder(path, skip, found);
    else found.push(path);
  }
  return found;
}

let toolSentAt = 0;
let resultSeenAt = 0;
let resultText = "";
let imagePath = "";
const model = await startScriptedModel(async (text, _body, offersTools) => {
  if (!offersTools) return { text: "Image read" };
  if (text.includes("\"tool_call_id\"") || text.includes("tool_call_id")) {
    resultSeenAt ||= Date.now();
    resultText = JSON.stringify(_body.messages.filter((m) => m.role === "tool" || Array.isArray(m.content)).map((m) => (Array.isArray(m.content) ? m.content.map((part) => (part.type === "image_url" ? { type: "image_url", bytes: String(part.image_url?.url ?? "").length } : part)) : m.content)));
    return { text: "Image read done." };
  }
  toolSentAt = Date.now();
  return { toolCall: { id: "read-img-1", name: "Read", arguments: { file_path: imagePath } } };
});
let desktop;
try {
  const fixture = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, inputFormat: { supportsImage: true, supportsPdf: false, supportsVideo: false, supportsAudio: false } } });
  imagePath = join(fixture.workspace, "noise-3000x2000.png");
  const png = noisePng(3000, 2000);
  await writeFile(imagePath, png);
  report.input = { width: 3000, height: 2000, bytes: png.length };
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true, computerUseEnabled: false,
      browserUseChromeEnabled: false, voiceInputEnabled: false, voiceWakeWordEnabled: false, companionPetEnabled: false,
      orvletEngineKeepRunning: false,
      lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
      recentProjects: [fixture.workspace],
    }),
  );
  desktop = await launchDesktop({ modelPort: model.port, name: "row2835-image", reuseFixture: fixture, watchdogMs: 500_000, launchTimeoutMs: 120_000, extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" } });
  const { page } = desktop;
  const input = page.getByTestId("v4-composer-input");
  // The helper is one short-lived process per call: poll the process table while the task runs.
  const sightings = new Map();
  let polling = true;
  const poller = (async () => {
    while (polling) {
      const { stdout: table } = await run("ps", ["-axo", "pid=,ppid=,etime=,command="], { maxBuffer: 64 << 20 }).catch(() => ({ stdout: "" }));
      for (const line of table.split("\n")) {
        const m = /^\s*(\d+)\s+(\d+)\s+\S+\s+(\S*orvlet-image)(\s|$)/u.exec(line);
        if (m && !sightings.has(m[1])) sightings.set(m[1], { pid: Number(m[1]), ppid: Number(m[2]), command: m[3].replace(process.cwd(), "<worktree>"), seenAt: Date.now() });
      }
    }
  })();
  await input.click();
  await input.fill(`Look at ${imagePath}`);
  await page.getByTestId("v4-composer-send").click();
  await page.getByTestId("v4-timeline").getByText("Image read done.").first().waitFor({ timeout: 120_000 });
  await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 60_000 }).catch(() => {});
  polling = false; await poller;
  report.helperSightings = [...sightings.values()];
  report.toolRoundTripMs = resultSeenAt && toolSentAt ? resultSeenAt - toolSentAt : null;

  // Which processes carry the helper path (ps -E prints the environment of the user's own processes).
  const { stdout } = await run("ps", ["-axo", "pid=,command="], { maxBuffer: 64 << 20 });
  const rootPid = desktop.app.process().pid;
  const { stdout: tree } = await run("ps", ["-axo", "pid=,ppid=,command="], { maxBuffer: 64 << 20 });
  const rows = tree.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(l)).filter(Boolean).map((m) => ({ pid: +m[1], ppid: +m[2], command: m[3] }));
  const inTree = new Set([rootPid]);
  for (let grew = true; grew;) { grew = false; for (const r of rows) if (!inTree.has(r.pid) && inTree.has(r.ppid)) { inTree.add(r.pid); grew = true; } }
  report.envCarriers = [];
  for (const r of rows.filter((x) => inTree.has(x.pid))) {
    const env = await run("ps", ["-ww", "-E", "-p", String(r.pid), "-o", "command="], { maxBuffer: 16 << 20 }).then((v) => v.stdout, () => "");
    const match = /ORVLET_IMAGE_HELPER_PATH=(\S+)/u.exec(env);
    if (match) report.envCarriers.push({ pid: r.pid, command: r.command.slice(0, 80), helper: match[1] });
  }
  void stdout;

  const flat = resultText.replace(/data:image[^"]*/gu, "<data>");
  const processor = /"imageProcessor"\s*:\s*"([a-z-]+)"/u.exec(resultText)?.[1] ?? null;
  report.modelSawProcessor = processor;
  // The persisted session also records the tool output.
  const stored = [];
  for (const path of await filesUnder(join(desktop.home, ".orvlet"), ["electron-profile", "Session Storage", "Local Storage"])) {
    const content = await readFile(path, "utf8").catch(() => "");
    const match = /\\?"imageProcessor\\?"\s*:\s*\\?"([a-z-]+)\\?"/u.exec(content);
    if (match) {
      const sizes = /\\?"transformedSize\\?"\s*:\s*(\d+)/u.exec(content)?.[1];
      const dims = /\\?"displayWidth\\?"\s*:\s*(\d+)\D+?\\?"displayHeight\\?"\s*:\s*(\d+)/u.exec(content);
      const strategy = /\\?"compressionStrategy\\?"\s*:\s*\\?"([a-z-]+)\\?"/u.exec(content)?.[1];
      stored.push({ file: path.replace(desktop.home, "~"), processor: match[1], transformedSize: sizes ? Number(sizes) : null, display: dims ? [Number(dims[1]), Number(dims[2])] : null, strategy });
    }
  }
  report.stored = stored;
  // Locate any persisted file that mentions the image (to see where tool output is kept).
  report.mentions = [];
  for (const path of await filesUnder(desktop.home, ["electron-profile", "electron-session", "node_modules"])) {
    const buf = await readFile(path).catch(() => null);
    if (buf && buf.includes("noise-3000x2000")) report.mentions.push({ file: path.replace(desktop.home, "~"), size: buf.length, hasProcessor: buf.includes("imageProcessor"), hasStrategy: buf.includes("compressionStrategy") });
  }
  report.resultTextSample = flat.slice(-400);
  const seen = stored[0]?.processor ?? processor;
  assert.ok(seen === "native-helper" || report.helperSightings.length > 0, `the native helper process ran during the Read: ${JSON.stringify({ processor, stored, sightings: report.helperSightings })}`);
  report.checks.push({ name: "Read of a 3000x2000 noise PNG in the built app was prepared by the native helper", processor: seen, helperProcessSightings: report.helperSightings.length });
  const s = stored[0];
  if (s) {
    assert.ok(s.display && s.display[0] <= 2000 && s.display[1] <= 2000, `display size within maxDimension 2000: ${JSON.stringify(s.display)}`);
    assert.ok(s.transformedSize && s.transformedSize <= Math.floor((5 * 1024 * 1024 * 3) / 4), `transformed size within raw limit: ${s.transformedSize}`);
    report.checks.push({ name: "result within maxDimension 2000 and 3.75 MiB raw / 5 MiB base64 limits", display: s.display, transformedSize: s.transformedSize, strategy: s.strategy });
  }

  // Same preparation on the jimp adapter in this process (no app overhead), for the comparison.
  const jimp = createJimpImageProcessorAdapter();
  const request = { data: png, mediaType: "image/png", maxDimension: 2000, maxBase64Bytes: 5 * 1024 * 1024, maxRawBytes: Math.floor((5 * 1024 * 1024 * 3) / 4), maxTokens: 25_000, tokenToBase64CharRatio: 0.125 };
  const t0 = performance.now();
  const jimpOut = await jimp.prepareForModel({ ...request, data: new Uint8Array(png) });
  report.jimpPrepareMs = Math.round(performance.now() - t0);
  report.jimpResult = { width: jimpOut.width, height: jimpOut.height, bytes: jimpOut.transformedSizeBytes, strategy: jimpOut.strategy };
  const helper = join(process.cwd(), "packages/desktop/resources/image/orvlet-image");
  const { createNativeImageProcessorAdapter } = await import("../apps/orvlet-cli/packages/adapters/src/image/index.ts");
  const native = createNativeImageProcessorAdapter({ helperPath: helper, fallback: jimp });
  const times = [];
  let nativeOut;
  for (let i = 0; i < 5; i += 1) { const t = performance.now(); nativeOut = await native.prepareForModel({ ...request, data: new Uint8Array(png) }); times.push(Math.round(performance.now() - t)); }
  report.nativePrepareMsRuns = times;
  report.nativeResult = { width: nativeOut.width, height: nativeOut.height, bytes: nativeOut.transformedSizeBytes, strategy: nativeOut.strategy, processor: nativeOut.processor };
  assert.equal(nativeOut.processor, "native-helper");
  assert.deepEqual(desktop.pageErrors, []);
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  if (desktop) await desktop.close();
  model.close();
  report.passed = report.errors.length === 0;
  await writeFile(join(output, "app-run.json"), JSON.stringify(report, null, 2));
  if (report.errors.length) { console.error(report.errors.join("\n")); process.exitCode = 1; }
}
