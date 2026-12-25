// Rows 3200 and 3196 real-app acceptance (lane q-ui-a): provider health (Refresh, interval, connection log, unavailable
// banner with a fix) and the thread details card (rows, hide / reset, Settings → Appearance).
// A loopback provider answers GET /models itself and forwards chat to the fixture model; closing it makes the provider
// unreachable. Run via the fixture queue:
//   node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/provider-health-task-details-real-app.q-ui-a.mjs --out <dir>
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const report = { rows: [3200, 3196], checks: [], failures: [], passed: false };
const outDir = process.env.ORVLET_TEST_OUT_DIR;
const check = (text, detail = {}) => { report.checks.push({ text, ...detail }); console.log(`CHECK ${text}`); };
const shot = async (page, name) => { if (outDir) await page.screenshot({ path: join(outDir, name) }).catch(() => {}); };

const model = await startFakeModel([{ text: ["Provider health fixture reply."] }], { skipMemoryExtraction: true });
const seen = { models: 0, chat: 0 };
const proxy = createServer((req, res) => {
  if (req.method === "GET" && /\/models\/?$/u.test(req.url ?? "")) {
    seen.models += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "fixture", object: "model" }, { id: "fixture-2", object: "model" }] }));
    return;
  }
  seen.chat += 1;
  const upstream = httpRequest({ host: "127.0.0.1", port: model.port, method: req.method, path: req.url, headers: req.headers }, (answer) => { res.writeHead(answer.statusCode ?? 502, answer.headers); answer.pipe(res); });
  req.pipe(upstream);
  upstream.on("error", () => { res.writeHead(502); res.end("upstream"); });
});
await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const proxyPort = proxy.address().port;
const fixture = await createAcpHome(proxyPort, undefined, { providerId: "local-health" });
// A cloud provider on a `.invalid` host: it can never resolve, so a check never reaches any server (coordinator 2026-11-09).
{
  const file = join(fixture.home, ".orvlet/v2/provider_config.json");
  const config = JSON.parse(await (await import("node:fs/promises")).readFile(file, "utf8"));
  config.config.providerConfigRules.providerRules.push({
    providerId: "cloud-invalid", templateId: "local-openai-compatible", providerName: "Cloud Invalid", enabled: true,
    config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: "https://cloud.example.invalid/v1" }, personalModelIds: ["cloud-model"] },
  });
  await writeFile(file, JSON.stringify(config));
}
// A fake `cursor-agent` older than the public ACP Registry's `cursor` entry sits on PATH; its `update` writes a marker (the update pill).
const fakeBin = join(fixture.home, "fakebin");
const updateMarker = join(fixture.home, "update-ran.txt");
await mkdir(fakeBin, { recursive: true });
await writeFile(join(fakeBin, "cursor-agent"), `#!/bin/sh\ncase "$1" in --version) echo "2026.01.01";; update) echo ran >> "${updateMarker}";; *) exit 0;; esac\n`);
await chmod(join(fakeBin, "cursor-agent"), 0o755);
fixture.env.PATH = `${fakeBin}:${process.env.PATH}`;
const updateRan = () => access(updateMarker).then(() => true, () => false);
const workspace = fixture.workspace;
await mkdir(workspace, { recursive: true });
await writeFile(join(workspace, "README.md"), "# provider health fixture\n");
await writeFile(join(fixture.home, ".orvlet/v2/setting.json"), JSON.stringify({
  chromiumHardwareAcceleration: false, computerUseEnabled: false, browserUseChromeEnabled: false, settingsSyncFirstRunPromptHandled: true,
  lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }], recentProjects: [workspace],
}));
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";

const openSection = async (page, id) => {
  await page.getByTestId("task-settings-button").click();
  const nav = page.getByTestId(`settings-section-nav-${id}`);
  if ((await nav.count()) === 0) { await page.getByTestId("settings-index-open").click(); await page.getByTestId(`settings-index-row-${id}`).click(); }
  else await nav.click();
};

let app;
let page;
try {
  const launched = await launchDesktop(fixture, "Orvlet q-ui-a health and details");
  app = launched.app;
  page = launched.page;
  await page.getByTestId(`workspace-item-${workspace}`).waitFor({ timeout: 60_000 });
  await page.getByTestId(`workspace-item-${workspace}`).click();
  const editor = page.getByTestId("v4-composer-input").filter({ visible: true }).first();
  await editor.waitFor({ timeout: 30_000 });
  await editor.fill("hello health");
  await page.getByTestId("v4-composer-send").filter({ visible: true }).first().click();
  await waitFor(async () => (await page.getByText("Provider health fixture reply.", { exact: false }).count()) > 0, "the fixture reply", 90_000);
  check("a task ran through the loopback provider");

  // ---- Row 3196: the thread details card ----
  const row = page.locator('[data-sidebar-task-row="true"]').first();
  await row.hover();
  const card = page.getByTestId("task-hover-card");
  await card.waitFor({ timeout: 15_000 });
  const shown = await card.locator("[data-task-details-row]").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-task-details-row")));
  for (const required of ["status", "model", "servers", "project", "updated"]) assert.ok(shown.includes(required), `row ${required} is shown (${shown.join(",")})`);
  check("the thread details card lists status, model, local servers, project and updated", { rows: shown, usage: shown.includes("usage") });
  await waitFor(async () => /None running|:\d+/u.test(await page.getByTestId("task-hover-servers").innerText().catch(() => "")), "the local servers row loaded", 15_000);
  await shot(page, "details-card.png");
  await card.locator('[data-task-details-row="updated"]').first().click({ button: "right" });
  await page.getByRole("menuitem", { name: /Hide updated/iu }).click();
  await waitFor(async () => (await card.locator('[data-task-details-row="updated"]').count()) === 0, "the updated row is hidden");
  await shot(page, "details-card-hidden-row.png");
  check("right-click → Hide removed the Updated row from the card");
  await row.hover();
  await card.waitFor({ timeout: 15_000 });
  await card.locator('[data-task-details-row="status"]').first().click({ button: "right" });
  await page.getByRole("menuitem", { name: /Reset rows/iu }).click();
  await waitFor(async () => (await card.locator('[data-task-details-row="updated"]').count()) === 1, "the updated row is back after Reset rows");
  check("right-click → Reset rows brought the hidden row back");
  await page.mouse.move(5, 5);

  await openSection(page, "appearance");
  const modelSwitch = page.getByTestId("task-details-row-model");
  await modelSwitch.scrollIntoViewIfNeeded();
  await modelSwitch.click();
  await waitFor(async () => (await modelSwitch.getAttribute("aria-checked")) === "false", "the model row switch is off");
  await shot(page, "settings-appearance-rows.png");
  await page.getByTestId("settings-back-button").click();
  await row.hover();
  await card.waitFor({ timeout: 15_000 });
  assert.equal(await card.locator('[data-task-details-row="model"]').count(), 0, "the model row is hidden by the Settings switch");
  await page.mouse.move(5, 5);
  await openSection(page, "appearance");
  await page.getByTestId("task-details-reset").scrollIntoViewIfNeeded();
  await page.getByTestId("task-details-reset").click();
  await waitFor(async () => (await page.getByTestId("task-details-row-model").getAttribute("aria-checked")) === "true", "Reset shows every row again");
  check("Settings → Appearance hides a row and Reset shows it again");
  await page.getByTestId("settings-back-button").click();

  // ---- Row 3200: provider health ----
  assert.equal(seen.models, 0, "nothing checked the provider before Refresh");
  await openSection(page, "modelProvider");
  await page.getByTestId("provider-health-refresh").click();
  const item = page.locator('[data-provider-health][data-provider-id="local-health"]');
  await item.waitFor({ timeout: 30_000 });
  assert.equal(await item.getAttribute("data-provider-health"), "ok");
  const perCheck = seen.models;
  assert.ok(perCheck >= 1, "Refresh asked the provider for its models");
  check("Refresh checked the provider once and shows it reachable with its model count", { text: await item.innerText() });
  await page.getByTestId("provider-connection-log").locator("summary").click();
  assert.match(await page.getByTestId("provider-connection-log").innerText(), /manual · local · .*Reachable, 2 models listed/u);
  assert.equal(((await page.getByTestId("provider-connection-log").innerText()).match(/manual · local/gu) ?? []).length, 1, "one check, one connection-log line");
  report.listingRequestsPerCheck = perCheck;
  await shot(page, "provider-health-ok.png");
  check("the connection log shows the manual check");
  await page.waitForTimeout(3000);
  assert.equal(seen.models, perCheck, "no hidden retry or background check");

  // Interval: off by default; the page's test hook shortens the timer; local providers are re-checked.
  await page.evaluate(() => { window.__orvletProviderHealthTickMs = 1500; });
  await page.getByTestId("provider-health-interval").getByRole("tab", { name: "5 min" }).filter({ visible: true }).first().click();
  await waitFor(async () => seen.models >= perCheck * 2, "the interval re-checked the local provider", 20_000);
  check("with an interval chosen, the local provider was re-checked on its own", { listingRequests: seen.models });
  const logText = () => page.getByTestId("provider-connection-log").innerText();
  assert.doesNotMatch(await logText(), /interval · cloud/u, "the interval did not touch the cloud provider");
  check("the interval re-checked only local providers: the log has no interval check of the cloud provider", { log: (await logText()).slice(0, 600) });
  await page.getByTestId("provider-health-cloud-checks").click();
  await waitFor(async () => /interval · cloud · Cloud Invalid/u.test(await logText()), "the opted-in interval checked the cloud provider", 20_000);
  check("with the cloud toggle on, the interval checked the cloud provider and the connection log records it", { log: (await logText()).slice(0, 800) });
  await page.getByTestId("provider-health-cloud-checks").click();
  await page.getByTestId("provider-health-interval").getByRole("tab", { name: "Off" }).filter({ visible: true }).first().click();
  const settled = seen.models;
  await page.waitForTimeout(4000);
  assert.ok(seen.models <= settled + perCheck, "turning the interval off stops the checks");
  check("turning the interval off stopped the checks");

  // Unavailable provider: close the loopback provider, Refresh, and the chat shows the banner.
  await new Promise((resolve) => { proxy.closeAllConnections(); proxy.close(() => resolve()); });
  await page.getByTestId("provider-health-refresh").click();
  await waitFor(async () => (await item.getAttribute("data-provider-health")) === "unreachable", "the provider reads unreachable", 30_000);
  await shot(page, "provider-health-unreachable.png");
  check("a stopped provider reads Not reachable with the reason", { text: await item.innerText() });
  await page.getByTestId("settings-back-button").click();
  const banner = page.getByTestId("provider-unavailable-banner");
  await banner.waitFor({ timeout: 30_000 });
  const bannerText = await banner.innerText();
  assert.match(bannerText, /local-health|Fixture|fixture/iu);
  assert.match(bannerText, /unavailable/iu);
  await shot(page, "provider-banner.png");
  check("the chat banner names the provider, gives the reason and offers the fix", { text: bannerText });
  await page.getByTestId("provider-banner-fix").click();
  await page.getByTestId("model-provider-nav-item-local-health").waitFor({ timeout: 30_000 });
  check("the banner's fix opened that provider's settings");
  // ---- Cloud provider unavailable: Refresh and the connection log (no network contact: the host is .invalid) ----
  // A cloud provider without an API key offers no model to pick, so no task can use it; its banner is the same component as the local one above.
  await page.getByTestId("provider-health-refresh").click();
  const cloudItem = page.locator('[data-provider-health][data-provider-id="cloud-invalid"]');
  await waitFor(async () => (await cloudItem.count()) > 0 && (await cloudItem.getAttribute("data-provider-health")) !== "ok", "the cloud provider reads unavailable", 60_000);
  await page.getByTestId("provider-connection-log").evaluate((el) => { el.open = true; });
  assert.match(await page.getByTestId("provider-connection-log").innerText(), /manual · cloud · Cloud Invalid/u);
  await shot(page, "cloud-provider-unavailable.png");
  check("Refresh showed the .invalid cloud provider unavailable and the connection log recorded the manual cloud check", { text: await cloudItem.innerText() });
  // ---- Custom models per instance: each provider keeps its own added model ids ----
  const personalModels = async (providerId) => {
    const parsed = JSON.parse(await readFile(join(fixture.home, ".orvlet/v2/provider_config.json"), "utf8"));
    const rule = parsed.config.providerConfigRules.providerRules.find((r) => r.providerId === providerId);
    return rule?.config?.personalModelIds ?? [];
  };
  const addCustomModel = async (providerId, modelId) => {
    await page.getByTestId(`model-provider-nav-item-${providerId}`).click();
    await page.getByTestId("model-provider-add-model-button").first().click();
    await page.getByPlaceholder("Model ID", { exact: true }).fill(modelId);
    await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
    await waitFor(async () => (await page.getByPlaceholder("Model ID", { exact: true }).count()) === 0, "the model dialog closed", 30_000);
    await waitFor(async () => (await personalModels(providerId)).includes(modelId), `${modelId} saved on ${providerId}`, 20_000);
  };
  await addCustomModel("local-health", "my-local-model");
  await addCustomModel("cloud-invalid", "my-cloud-model");
  const localModels = await personalModels("local-health");
  const cloudModels = await personalModels("cloud-invalid");
  assert.ok(localModels.includes("my-local-model") && !localModels.includes("my-cloud-model"), `local-health keeps only its own: ${localModels}`);
  assert.ok(cloudModels.includes("my-cloud-model") && !cloudModels.includes("my-local-model"), `cloud-invalid keeps only its own: ${cloudModels}`);
  await shot(page, "custom-models-per-instance.png");
  check("a custom model id added to each provider instance is stored on that instance only", { local: localModels, cloud: cloudModels });

  // ---- Update notice and Update now (opt-in; one public registry request; the FIRST Refresh shows it) ----
  assert.equal(await page.getByTestId("provider-update-now").count(), 0, "no update notice while the opt-in is off");
  check("with the update-check opt-in off, Refresh shows no update notice");
  await page.getByTestId("provider-update-checks").click();
  await page.getByTestId("provider-health-refresh").click();
  await page.getByTestId("provider-update-summary").waitFor({ timeout: 45_000 });
  report.updateSummary = await page.getByTestId("provider-update-summary").innerText();
  await page.getByTestId("provider-update-now").first().waitFor({ timeout: 15_000 });
  report.pillShownOnFirstRefresh = true;
  await shot(page, "update-pill.png");
  check("with the opt-in on, the FIRST Refresh showed 'Update now' for an agent older than the registry's", { text: (await page.getByTestId("provider-update-now").first().locator("xpath=ancestor::*[contains(., 'available')][1]").innerText().catch(() => "")).slice(0, 300) });
  await page.getByTestId("provider-update-now").first().click();
  assert.match(await page.locator("body").innerText(), /Approve running exactly: .*cursor-agent update/u);
  assert.equal(await updateRan(), false, "nothing ran before approval");
  await page.getByRole("button", { name: "Cancel" }).filter({ visible: true }).first().click();
  await page.waitForTimeout(1500);
  assert.equal(await updateRan(), false, "Cancel ran nothing");
  check("Update now showed the exact command and asked for approval; Cancel ran nothing");
  await page.getByTestId("provider-update-now").first().click();
  await page.getByTestId("provider-update-approve").click();
  await waitFor(updateRan, "the agent's own update command ran after approval", 30_000);
  await waitFor(async () => /updated\./u.test(await page.locator("body").innerText()), "the outcome is shown", 15_000);
  check("Run update ran the agent's own update command once approved and reported the outcome", { marker: (await readFile(updateMarker, "utf8")).trim() });
  report.passed = true;
} catch (error) {
  report.failures.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
  try { await shot(page, "failure.png"); report.pageText = (await page.locator("body").innerText()).slice(0, 1500); } catch {}
} finally {
  report.seen = seen;
  if (outDir) {
    await mkdir(outDir, { recursive: true }).catch(() => {});
    await writeFile(join(outDir, "receipt.json"), JSON.stringify(report, null, 2)).catch(() => {});
  }
  await quitDesktop(app).catch(() => {});
  await model.close().catch(() => {});
  proxy.close();
  console.log(JSON.stringify({ passed: report.passed, failures: report.failures.map((f) => f.split("\n")[0]) }));
}
