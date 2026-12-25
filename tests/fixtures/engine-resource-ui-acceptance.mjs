// Opt-in Electron acceptance for rows 1164 and 1289: the real desktop app, a real release Orvlet
// Engine (ORVLET_ACCEPTANCE_ENGINE_DIR, copied into the disposable app resources by the caller) and
// a small MLX model cloned from the local Hugging Face cache into the disposable home. The resource
// HUD and the CPU/GPU utilization timeline are read while the engine generates. Nothing is
// downloaded; the engine is reached only on loopback.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { request as httpRequest } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createAcpHome,
  startFakeModel,
} from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const desktopAppPath = join(root, "packages/desktop");
const require = createRequire(join(desktopAppPath, "package.json"));
const { _electron } = require("playwright-core");
const sourceModel = process.env.ORVLET_ACCEPTANCE_MODEL_DIR;
const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(
  sourceModel && output,
  "ORVLET_ACCEPTANCE_MODEL_DIR and ORVLET_FIXTURE_OUTPUT are required",
);
const report = { output, phase: "prepared", samples: [], passed: false };
let app;
let page;
let model;
let fixture;

async function waitFor(read, label, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function phase(name) {
  report.phase = name;
  await writeFile(join(output, "run.json"), `${JSON.stringify(report, null, 2)}\n`);
}

const enginePath = join(desktopAppPath, "resources/orvlet-engine/orvlet-engine");
const visibleText = (testId) =>
  page
    .getByTestId(testId)
    .first()
    .innerText()
    .catch(() => "");

/** Plain node:http client: undici fetch sends Sec-Fetch headers, which the engine refuses as a browser. */
function httpJson(url, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const sized = body ? { ...headers, "Content-Length": Buffer.byteLength(body) } : headers;
    const req = httpRequest(url, { method, headers: sized }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (text += chunk));
      response.on("end", () => {
        try {
          resolve({ status: response.statusCode, body: JSON.parse(text) });
        } catch {
          resolve({ status: response.statusCode, body: text });
        }
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function osReadings(pid) {
  const footprint = await run("/usr/bin/footprint", ["-p", String(pid)])
    .then(({ stdout }) => stdout.match(/Footprint:\s*([\d.]+\s*[KMG]B)/u)?.[1] ?? null)
    .catch(() => null);
  const gpu = await run("/usr/sbin/ioreg", ["-r", "-c", "AGXAccelerator", "-d", "1"])
    .then(({ stdout }) => Number(stdout.match(/"Device Utilization %"=(\d+)/u)?.[1] ?? NaN))
    .catch(() => NaN);
  const cpu = await run("/bin/ps", ["-o", "%cpu=", "-p", String(pid)])
    .then(({ stdout }) => Number(stdout.trim()))
    .catch(() => NaN);
  return {
    footprint,
    agxDeviceUtilizationPercent: Number.isFinite(gpu) ? gpu : null,
    enginePsCpuPercent: Number.isFinite(cpu) ? cpu : null,
  };
}

async function runAcceptance() {
  await phase("engine-running");
  const state = await waitFor(async () => {
    const text = await visibleText("engine-monitor-state");
    return /Running on 127\.0\.0\.1:\d+/u.test(text) ? text : false;
  }, "engine running");
  const port = Number(state.match(/127\.0\.0\.1:(\d+)/u)[1]);
  const pid = Number(
    (await run("/usr/bin/pgrep", ["-f", enginePath])).stdout.trim().split("\n")[0],
  );
  report.engine = { state, port, pid };

  await phase("load-model");
  // Keys can use only the loaded model, so load it through Model library > Library > Load.
  await page.getByTestId("model-library-tab-library").click();
  const load = page.getByTestId("model-library-load").first();
  await load.waitFor({ timeout: 30_000 });
  await load.click();
  await page.getByTestId("model-library-unload").first().waitFor({ timeout: 120_000 });
  await page.getByTestId("model-library-tab-engine").click();
  report.engine.loadedState = await waitFor(
    async () => {
      const text = await visibleText("engine-monitor-state");
      return /No model loaded/u.test(text) ? false : text;
    },
    "model loaded",
    120_000,
  );

  await phase("create-api-key");
  await page.getByTestId("engine-api-keys-name").fill("resource acceptance");
  await page.getByTestId("engine-api-keys-create").click();
  const key = (await page.getByTestId("engine-api-keys-created").innerText()).trim();
  assert.ok(key.length > 16, "a local Engine API key was created");
  await page.getByRole("button", { name: "Done" }).click();
  const headers = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
  // API keys are accepted by the separate key listener the card names, not the internal port.
  const cardText = await visibleText("engine-api-keys");
  report.apiKeysCard = cardText
    .replaceAll(key, "[key]")
    .replace(/orvlet-key-\w+/gu, "[key prefix]")
    .slice(0, 2_000);
  const listenerPort = Number(
    cardText.match(/(?:127\.0\.0\.1|localhost):(\d+)/u)?.[1] ??
      (await page
        .getByTestId("engine-api-keys-port")
        .inputValue()
        .catch(() => "")),
  );
  assert.ok(listenerPort > 0, "key listener port shown");
  report.engine.keyListenerPort = listenerPort;
  const apiBase = `http://127.0.0.1:${listenerPort}`;
  const models = (await httpJson(`${apiBase}/v1/models`, { headers })).body;
  const modelId = (models.data ?? [])
    .map((entry) => entry.id)
    .find((id, _index, ids) => /qwen/iu.test(id) || ids.length === 1);
  assert.ok(modelId, `library model listed: ${JSON.stringify(models).slice(0, 400)}`);
  report.modelId = modelId;

  await phase("hud-open");
  await page.getByTestId("engine-resource-hud-toggle").click();
  await page.getByTestId("engine-resource-hud").waitFor();
  report.hudIdle = await visibleText("engine-resource-hud");
  report.osIdle = await osReadings(pid);

  await phase("generate");
  // Back-to-back requests keep the engine generating for about 20 s, longer than the HUD's 2 s poll.
  let finished = false;
  const completions = [];
  const generation = (async () => {
    const until = Date.now() + 20_000;
    while (Date.now() < until) {
      completions.push(
        await httpJson(`${apiBase}/v1/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: modelId,
            messages: [
              {
                role: "user",
                content: `Story ${completions.length + 1}: write a long, detailed story about a lighthouse. /no_think`,
              },
            ],
            temperature: 0,
            max_tokens: 2000,
          }),
        }),
      );
    }
  })().finally(() => {
    finished = true;
  });
  const started = Date.now();
  while (!finished && Date.now() - started < 120_000) {
    const sample = {
      at: new Date().toISOString(),
      hud: await visibleText("engine-resource-hud"),
      timeline: await visibleText("engine-resource-utilization"),
      memory: await visibleText("engine-monitor-memory"),
      rate: await visibleText("engine-monitor-rate"),
      os: await osReadings(pid),
    };
    report.samples.push(sample);
    if (report.samples.length === 8) {
      await page.screenshot({ path: join(output, "generating.png") });
      report.hudGeometry = await page.getByTestId("engine-resource-hud").evaluate((element) => {
        const box = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        const topmost = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return {
          box: { x: box.x, y: box.y, width: box.width, height: box.height },
          viewport: { width: innerWidth, height: innerHeight },
          visibility: style.visibility,
          opacity: style.opacity,
          zIndex: style.zIndex,
          position: style.position,
          centerHitsHud: Boolean(topmost && element.contains(topmost)),
          centerHit:
            topmost?.closest("[data-testid]")?.getAttribute("data-testid") ?? topmost?.tagName,
        };
      });
      await page
        .getByTestId("engine-resource-hud")
        .screenshot({ path: join(output, "generating-hud.png") });
      const timeline = page.getByTestId("engine-resource-utilization");
      await timeline.scrollIntoViewIfNeeded();
      await timeline.screenshot({
        path: join(output, "generating-timeline.png"),
      });
    }
    await delay(1_000);
  }
  await generation;
  report.completions = completions.map((entry) => ({
    status: entry.status,
    usage: entry.body?.usage,
    finishReason: entry.body?.choices?.[0]?.finish_reason,
  }));
  assert.ok(completions.length > 0 && completions.every((entry) => entry.status === 200));
  await delay(2_500);
  report.hudAfter = await visibleText("engine-resource-hud");
  report.timelineAfter = await visibleText("engine-resource-utilization");
  await page.screenshot({ path: join(output, "after-generation.png") });
  // The HUD belongs to the window, not Settings: it stays over the workspace.
  await page.getByText("Back to workspace", { exact: true }).click();
  await page.getByTestId("v4-composer-input").waitFor();
  await delay(2_500);
  report.hudInWorkspace = await visibleText("engine-resource-hud");
  await page.screenshot({ path: join(output, "workspace-with-hud.png") });

  const busy = report.samples.filter((sample) => /tok\/s/u.test(sample.hud));
  assert.ok(busy.length >= 2, "HUD showed a live rate during generation");
  assert.ok(
    report.samples.some((sample) => /CPU\s+\d+(\.\d+)?%/u.test(sample.timeline)),
    "timeline showed a measured CPU sample during generation",
  );
  // specs/engine-resource-utilization-timeline-row1289-v153.md: the ANE is "Unavailable" in every state.
  assert.match(report.timelineAfter, /Apple Neural Engine \(ANE\): Unavailable/u, "ANE stays unavailable (nothing plotted or inferred)");
  assert.match(report.hudAfter, /Nominal|Fair|Serious|Critical/u, "categorical thermal state");
  // Row 1164 review: the HUD is visible and on top on the Settings page, shows the row 1289
  // best-effort GPU reading while generating, and never a temperature number.
  assert.equal(report.hudGeometry?.centerHitsHud, true, "HUD is on top on the Settings page");
  assert.ok(
    report.samples.some((sample) => /GPU utilization\n\d+% \(best effort\)/u.test(sample.hud)),
    "best-effort GPU reading in the HUD while generating",
  );
  assert.match(report.hudAfter, /Temperature\nNot available on macOS \(see thermal state\)/u);
  report.passed = true;
  await phase("passed");
}

try {
  await mkdir(output, { recursive: true });
  model = await startFakeModel([]);
  fixture = await createAcpHome(model.port);
  const libraryModel = join(fixture.home, "models", "qwen3-0.6b-4bit");
  await mkdir(join(fixture.home, "models"), { recursive: true });
  // APFS clone of the already-downloaded snapshot (symlinks dereferenced); the cache is not touched.
  await run("/bin/cp", ["-cRL", sourceModel, libraryModel]);
  await mkdir(join(fixture.home, ".orvlet/v2"), { recursive: true });
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      computerUseEnabled: false,
      browserUseChromeEnabled: false,
      companionPetEnabled: false,
      settingsSyncFirstRunPromptHandled: true,
      orvletModelsDirectory: join(fixture.home, "managed"),
      orvletModelLibraryFolders: [{ id: "mlx", path: libraryModel }],
      lastWorkspaceSession: [
        {
          kind: "local",
          workspacePath: fixture.workspace,
          workspacePurpose: "project",
        },
      ],
      recentProjects: [fixture.workspace],
    }),
  );
  report.source = {
    buildMeta: JSON.parse(
      await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8"),
    ),
  };
  await phase("launch");
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", desktopAppPath],
    cwd: desktopAppPath,
    env: {
      ...fixture.env,
      ORVLET_DESKTOP_HOME_DIR: fixture.home,
      ORVLET_DESKTOP_USER_DATA_DIR: join(fixture.home, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(fixture.home, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet engine resource acceptance ${process.pid}`,
      ORVLET_HOME: join(fixture.home, ".orvlet"),
      ORVLET_LOCAL_RUNTIME_DETECTION: "off",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 60_000,
  });
  page = await waitFor(async () => {
    for (const candidate of app.windows()) {
      if (
        await candidate
          .getByTestId("v4-composer-input")
          .count()
          .catch(() => 0)
      )
        return candidate;
    }
    return false;
  }, "main window");
  page.setDefaultTimeout(25_000);
  await phase("open-settings");
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Model library", exact: true }).click();
  await delay(1_500);
  await page.screenshot({ path: join(output, "model-library.png") });
  await page.getByTestId("model-library-tab-engine").click();
  await delay(1_500);
  await runAcceptance();
} catch (error) {
  report.failure = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  if (page) await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  await phase("failed");
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  if (app) {
    const pid = app.process().pid;
    await app.close().catch(() => {});
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  await model?.close();
  await fixture?.cleanup();
}
