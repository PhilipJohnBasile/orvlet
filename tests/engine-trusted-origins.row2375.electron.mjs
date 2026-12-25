// Real Electron acceptance for row 2375 (specs/orvlet-engine-serving.md, "Trusted origins").
// Run: node scripts/run-fixture-queue.mjs submit --fixture tests/engine-trusted-origins.row2375.electron.mjs ...
// Settings > Model library > Engine monitor > Trusted browser origins: invalid lines are rejected with a message and
// Save stays off; valid lines are normalized, de-duplicated and persisted to settings.json. When the app has a built
// engine (packages/desktop/resources/orvlet-engine/orvlet-engine) the engine's loopback API is then called from this
// process with and without an Origin header: no Origin 200, other Origin 403 without CORS, trusted Origin without the
// key 401, trusted Origin with the key 200 plus Access-Control-Allow-Origin and Vary, preflight 200.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, root, startScriptedModel } from "./fixtures/desktop-session.mjs";

const output = process.env.ORVLET_TEST_OUT_DIR || `/tmp/orvlet-row2375-${process.pid}`;
await mkdir(output, { recursive: true });
const report = { row: 2375, startedAt: new Date().toISOString(), checks: [], errors: [], engineProved: false };
const check = (text, detail) => {
  report.checks.push(detail === undefined ? text : { name: text, ...detail });
  console.log(`PASS ${text}`);
};
async function waitFor(read, label, timeout = 30_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await read();
    if (value) return value;
    await delay(200);
  }
  throw new Error(`Timed out: ${label}`);
}
const enginePath = join(root, "packages/desktop/resources/orvlet-engine/orvlet-engine");
report.engineBinaryPresent = existsSync(enginePath);
const TRUSTED = "http://localhost:5173";
const model = await startScriptedModel(async () => ({ text: "Fixture title" }));
let desktop;
try {
  desktop = await launchDesktop({ modelPort: model.port, name: "row2375-trusted-origins", launchTimeoutMs: 240_000, watchdogMs: 600_000 });
  const { page, home } = desktop;
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Model library", exact: true }).click();
  await page.getByTestId("model-library-tab-engine").click();
  const input = page.getByTestId("engine-trusted-origins-input");
  const save = page.getByTestId("engine-trusted-origins-save");
  await input.scrollIntoViewIfNeeded();
  await input.fill(`${TRUSTED}\nhttp://example.test/path`);
  const message = await page.getByTestId("engine-trusted-origins-error").innerText();
  assert.match(message, /http:\/\/example\.test\/path is not an origin\. Use http:\/\/ or https:\/\//u);
  assert.equal(await save.isDisabled(), true, "Save is off while a line is invalid");
  await page.screenshot({ path: join(output, "01-invalid.png") });
  check("An invalid line (with a path) is rejected with the message naming it, and Save stays disabled", { message });

  await input.fill(`${TRUSTED}/\nhttp://App.Example.test:8080\n${TRUSTED}`);
  assert.equal(await page.getByTestId("engine-trusted-origins-error").count(), 0);
  await save.click();
  const settingsFile = join(home, ".orvlet/v2/setting.json");
  const saved = await waitFor(async () => {
    const list = JSON.parse(await readFile(settingsFile, "utf8")).orvletEngineTrustedOrigins;
    return Array.isArray(list) && list.length ? list : null;
  }, "settings.json holds the origins");
  assert.deepEqual(saved, [TRUSTED, "http://app.example.test:8080"]);
  await page.screenshot({ path: join(output, "02-saved.png") });
  check("Valid lines are normalized, de-duplicated and persisted in settings.json", { saved });

  if (!report.engineBinaryPresent) {
    report.engineNote = `No built engine at ${enginePath}; the HTTP half is unproven in this run.`;
  } else {
    // The app's own engine key is held by Main (the Settings keys are a separate gateway that refuses every Origin),
    // so the loopback API is exercised on an engine this process starts with the options the app derives from the
    // settings.json it just saved, then reconfigures with the empty list to prove a running engine takes changes.
    const { startOrvletEngineProcess } = await import("../packages/desktop/src/main/orvletEngineProcess.ts");
    const { buildOrvletEngineOptions } = await import("../packages/shared/src/orvlet-engine-options.ts");
    const settings = JSON.parse(await readFile(settingsFile, "utf8"));
    const dataRoot = join(home, "engine-data");
    await mkdir(dataRoot, { recursive: true });
    const derived = buildOrvletEngineOptions(settings, dataRoot, home);
    assert.deepEqual(derived.trustedOrigins, saved, "the app's settings produce the trustedOrigins engine option");
    const options = derived;
    const token = randomBytes(32).toString("hex");
    const engine = await startOrvletEngineProcess({
      executablePath: enginePath,
      token,
      engineOptions: options,
      env: { PATH: process.env.PATH, HOME: home, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) },
      logger: { info: (m) => console.log("engine:", m), warn: (m) => console.log("engine warn:", m) },
      startTimeoutMs: 120_000,
    });
    try {
      const base = `http://127.0.0.1:${engine.port}`;
      const call = async (path, { method = "GET", headers = {} } = {}) => {
        const response = await fetch(`${base}${path}`, { method, headers });
        return { status: response.status, headers: Object.fromEntries(response.headers), body: (await response.text()).slice(0, 200) };
      };
      const auth = { authorization: `Bearer ${token}` };
      const results = {
        noOrigin: await call("/v1/models", { headers: auth }),
        otherOrigin: await call("/v1/models", { headers: { ...auth, origin: "http://evil.example.test" } }),
        trustedNoKey: await call("/v1/models", { headers: { origin: TRUSTED } }),
        trustedWithKey: await call("/v1/models", { headers: { ...auth, origin: TRUSTED } }),
        preflight: await call("/v1/models", { method: "OPTIONS", headers: { origin: TRUSTED, "access-control-request-method": "GET", "access-control-request-headers": "authorization" } }),
      };
      report.http = results;
      assert.equal(results.noOrigin.status, 200);
      assert.equal(results.noOrigin.headers["access-control-allow-origin"], undefined);
      assert.equal(results.otherOrigin.status, 403);
      assert.equal(results.otherOrigin.headers["access-control-allow-origin"], undefined);
      assert.equal(results.trustedNoKey.status, 401);
      assert.equal(results.trustedWithKey.status, 200);
      assert.equal(results.trustedWithKey.headers["access-control-allow-origin"], TRUSTED);
      assert.match(results.trustedWithKey.headers.vary ?? "", /Origin/iu);
      assert.equal(results.preflight.status, 200);
      assert.equal(results.preflight.headers["access-control-allow-origin"], TRUSTED);
      assert.match(results.preflight.headers["access-control-allow-headers"] ?? "", /authorization/u);
      check("Engine API from the saved list: no Origin 200; other Origin 403 without CORS; trusted Origin without key 401; with key 200 + CORS + Vary; preflight 200");
      await engine.request("configure", { options: { ...options, trustedOrigins: [] } });
      const after = await call("/v1/models", { headers: { ...auth, origin: TRUSTED } });
      report.http.afterEmptyList = after;
      assert.equal(after.status, 403, "a configure with an empty list revokes the origin on the running engine");
      await engine.request("configure", { options });
      assert.equal((await call("/v1/models", { headers: { ...auth, origin: TRUSTED } })).status, 200, "and configure with the list restores it");
      report.engineProved = true;
      check("A running engine takes list changes through configure (revoked to 403, restored to 200)");
    } finally {
      await engine.stop().catch(() => {});
    }
  }
  assert.deepEqual(desktop.pageErrors, []);
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  if (desktop) await desktop.close();
  model.close();
  report.finishedAt = new Date().toISOString();
  await writeFile(join(output, "app-run.json"), JSON.stringify({ ...report, passed: report.errors.length === 0 }, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
