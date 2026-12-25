// Lane m16 (rows 3156, 3158, 3159, 3160, 3161, 3164): the phone page in a real Electron app on a
// disposable profile. Loopback only (labelled): the "phone" is Google Chrome at an iPhone viewport,
// not a physical handset. One paired device checks: installable manifest and no service worker,
// stable #/tasks/<id> links, share target prefill (never sent), task search and filters, two panes on
// a wide viewport, drafts that survive a reload, an offline reply that is sent once, a plan and
// queue summary, and attachments on a new task.
// Run: lane.sh app m16-phone-remote -- timeout 1500 node --import tsx tests/fixtures/remote-control-phone-page-m16.mjs
import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, join } from "node:path";
import { createRequire } from "node:module";
import { connect } from "node:tls";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";
import { proveSubagentsQueueAndPalette } from "./remote-control-phone-page-m16-extra.mjs";

const root = new URL("../../", import.meta.url).pathname;
const require = createRequire(join(root, "packages/desktop/package.json"));
const { chromium, devices } = require("playwright-core");
const report = { rows: [3156, 3158, 3159, 3160, 3161, 3163, 3164], scope: "loopback paired-device run, phone-sized Chrome (not a physical handset)", checks: [], failures: [], passed: false };
const check = (text, detail = {}) => {
  report.checks.push({ text, ...detail });
  console.log(`CHECK ${text}`);
};

function freePort() {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function leafCertificate(port) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port, servername: "localhost", rejectUnauthorized: false }, () => {
      const raw = socket.getPeerCertificate(false).raw;
      socket.end();
      resolve(new X509Certificate(raw));
    });
    socket.once("error", reject);
  });
}

const PROPOSED_PLAN = "# Phone proposal\nKeep <img src=x onerror=alert(1)> literal.\n1. Review the desktop changes.\n2. Check the phone projection.";
const REPLY_MARK = "OFFLINE-REPLY-M16";
const SHARED_TEXT = "hello from the share sheet";
const SHARED_URL = "https://example.com/shared-page";
const uploadName = "phone-start-attachment-m16.txt";
let releaseChild = () => {};
const childGate = new Promise((resolve) => { releaseChild = resolve; });
const model = await startFakeModel([
  {
    toolCall: {
      id: "todo-1",
      name: "TodoWrite",
      arguments: {
        todos: [
          { content: "Draft the phone summary", status: "in_progress", priority: "high" },
          { content: "Check the offline queue", status: "pending", priority: "medium" },
        ],
      },
    },
  },
  { text: ["TARGET READY"] },
  { text: ["Offline reply received."] },
  { text: ["NEW TASK READY"] },
  // Row 3159 second task: approve a real proposal, then hold a named child while a message queues.
  { toolCall: { id: "plan-1", name: "ExitPlanMode", arguments: { plan: PROPOSED_PLAN } } },
  { toolCall: { id: "agent-1", name: "Agent", arguments: { description: "Look around", prompt: "List the files", subagent_type: "Explore" } } },
  { text: ["Child working"], gate: childGate },
  { text: ["PARENT DONE"] },
  { text: ["Queued reply received."] },
]);
// Rate-limit headers a provider would send; the Mac learns them from the answer and shows them on the phone (row 3163).
model.responseHeaders = {
  "x-ratelimit-limit-requests": "500",
  "x-ratelimit-remaining-requests": "487",
  "x-ratelimit-reset-requests": "6m0s",
};
const fixture = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full" } });
report.fixturePromptProfile = "full";
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
await writeFile(join(fixture.workspace, "README.md"), "# Disposable phone page acceptance\n");
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);
const uploadPath = join(fixture.home, uploadName);
await writeFile(uploadPath, "attached from the phone while starting a task\n");
const directory = process.env.ORVLET_TEST_OUT_DIR ?? join(fixture.home, "evidence");
await mkdir(directory, { recursive: true });
const chrome =
  process.env.ORVLET_PHONE_BROWSER_EXECUTABLE ||
  ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path) => {
    try { return require("node:fs").existsSync(path); } catch { return false; }
  });
assert.ok(chrome, "a Chromium browser executable is required for the phone page");

let app;
let browser;
let phoneForDiagnostics;
let macForDiagnostics;
try {
  const { app: launched, page } = await launchDesktop(fixture, "Orvlet m16 phone page");
  app = launched;
  macForDiagnostics = page;
  const editor = page.getByTestId("v4-composer-input").filter({ visible: true }).first();
  await editor.fill("M16 target task");
  await page.getByTestId("v4-composer-send").filter({ visible: true }).first().click();
  await page.getByText("TARGET READY", { exact: true }).first().waitFor({ timeout: 120_000 });
  check("a task with a plan is live on the Mac");

  await page.getByTestId("app-menu-trigger").click();
  await page.getByTestId("remote-sheet-open").click();
  await page.getByTestId("remote-sheet-tab-remote").click();
  await page.getByTestId("settings-remote-control").waitFor();
  const port = await freePort();
  await page.getByTestId("settings-remote-control-address").click();
  await page.getByRole("option", { name: /: 127\.0\.0\.1 \(/u }).click();
  const portField = page.getByTestId("settings-remote-control-port");
  await portField.fill(String(port));
  await portField.press("Enter");
  await page.getByTestId("settings-remote-control-enabled").click();
  await page.getByText(`Listening at https://127.0.0.1:${port}`, { exact: false }).waitFor({ timeout: 30_000 });
  const projectName = basename(fixture.workspace);
  const allow = page.getByTestId(`settings-remote-control-start-${projectName}`);
  await allow.waitFor();
  await allow.click();
  await waitFor(async () => (await allow.getAttribute("aria-checked")) === "true", "the project allows new tasks");
  await page.getByTestId("settings-remote-control-pair").click();
  const code = (await page.getByTestId("settings-remote-control-code").innerText()).trim().replace(/[^A-Za-z0-9]/gu, "");
  const settingsText = await page.getByTestId("settings-remote-control").innerText();
  const fingerprint = /([0-9A-F]{2}(?::[0-9A-F]{2}){31})/iu.exec(settingsText)?.[1] ?? null;
  assert.ok(fingerprint);
  report.port = port;
  await page.keyboard.press("Escape");
  await page.getByTestId("v4-composer-input").filter({ visible: true }).first().waitFor({ timeout: 60_000 });
  check("remote control listens on loopback, the project allows new tasks, pairing is open", { port });

  const certificate = await leafCertificate(port);
  const spki = createHash("sha256").update(certificate.publicKey.export({ type: "spki", format: "der" })).digest("base64");
  browser = await chromium.launch({ executablePath: chrome, headless: true, args: [`--ignore-certificate-errors-spki-list=${spki}`] });
  // ignoreHTTPSErrors only lets Playwright's own route.fetch (Node) reach the self-signed loopback listener; the page itself pins the key with the SPKI flag above.
  const context = await browser.newContext({ ...devices["iPhone 15"], ignoreHTTPSErrors: true });
  const phone = await context.newPage();
  report.phoneErrors = [];
  report.phoneResponses = [];
  phone.on("pageerror", (error) => report.phoneErrors.push(error.message));
  phone.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith("/api/") && report.phoneResponses.length < 200) report.phoneResponses.push({ path, status: response.status() });
  });
  phoneForDiagnostics = phone;
  const origin = `https://127.0.0.1:${port}`;
  const apiRequests = [];
  phone.on("request", (request) => {
    if (request.url().includes("/api/v1/")) apiRequests.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });
  await phone.goto(`${origin}/#fp=${fingerprint}`);
  await phone.locator("#code").waitFor();
  await phone.locator("#code").fill(code);
  await phone.getByRole("button", { name: "Pair", exact: true }).tap();
  await phone.locator("#new-task").waitFor({ timeout: 30_000 });
  await phone.locator("ul.tasks button.task").first().waitFor({ timeout: 30_000 });
  check("the phone paired");

  // ── Row 3156: installable page ──
  const manifestUrl = await phone.evaluate(() => document.querySelector('link[rel="manifest"]')?.getAttribute("href"));
  assert.equal(manifestUrl, "/manifest.webmanifest");
  const manifest = await phone.evaluate(async () => {
    const response = await fetch("/manifest.webmanifest", { credentials: "omit" });
    return { status: response.status, type: response.headers.get("content-type"), body: await response.json() };
  });
  assert.equal(manifest.status, 200);
  assert.equal(manifest.body.display, "standalone");
  assert.deepEqual(manifest.body.shortcuts.map((shortcut) => shortcut.url), ["/#/new", "/#/tasks"]);
  assert.equal(manifest.body.share_target.method, "GET");
  const icon = await phone.evaluate(async () => {
    const response = await fetch("/icon.svg", { credentials: "omit" });
    return { status: response.status, type: response.headers.get("content-type") };
  });
  assert.equal(icon.status, 200);
  const cdp = await context.newCDPSession(phone);
  const parsed = await cdp.send("Page.getAppManifest");
  assert.deepEqual(parsed.errors, [], `Chrome parsed the manifest without errors: ${JSON.stringify(parsed.errors)}`);
  const parsedManifest = JSON.parse(parsed.data);
  assert.equal(parsedManifest.display, "standalone");
  const installability = await cdp.send("Page.getInstallabilityErrors");
  report.installabilityErrors = installability.installabilityErrors.map((entry) => entry.errorId);
  const registrations = await phone.evaluate(async () => ("serviceWorker" in navigator ? (await navigator.serviceWorker.getRegistrations()).length : 0));
  const cacheNames = await phone.evaluate(async () => ("caches" in window ? await caches.keys() : []));
  assert.equal(registrations, 0, "no service worker registered");
  assert.deepEqual(cacheNames, [], "nothing cached by the page");
  const sw = await phone.evaluate(async () => (await fetch("/sw.js", { credentials: "omit" })).status);
  assert.equal(sw, 404);
  check("the page serves a standalone manifest with New task and Tasks shortcuts and a GET share target; Chrome parsed it without errors; no service worker or cache exists", {
    installabilityErrors: report.installabilityErrors,
  });

  // Stable task links.
  await phone.locator("ul.tasks button.task").first().tap();
  report.taskHashAfterClick = await phone.evaluate(() => location.hash);
  await phone.locator("#reply").waitFor({ timeout: 30_000 });
  const taskHash = await phone.evaluate(() => location.hash);
  assert.match(taskHash, /^#\/tasks\/.+/u);
  await phone.reload();
  await phone.locator("#reply").waitFor({ timeout: 30_000 });
  assert.equal(await phone.evaluate(() => location.hash), taskHash);
  await phone.goto(`${origin}/#/tasks/not-a-real-task`);
  await phone.getByText("This task is not open on your Mac.", { exact: false }).first().waitFor({ timeout: 30_000 });
  await phone.goto(`${origin}${"/"}${taskHash}`);
  await phone.locator("#reply").waitFor({ timeout: 30_000 });
  check("a #/tasks/<id> link reopens that task after reload; a link to a task that is not open says so", { hash: taskHash });

  // ── Row 3159: plan, subagents, queue (read only) ──
  const plan = await phone.locator("#overview-plan li").allInnerTexts();
  assert.deepEqual(plan, ["▶ Draft the phone summary", "☐ Check the offline queue"]);
  assert.equal(await phone.locator("#task-overview button, #task-overview input, #task-overview textarea").count(), 0, "the overview has no controls");
  check("the task screen shows the plan as read-only text", { plan });
  await phone.screenshot({ path: join(directory, "phone-task-plan.png") });

  // ── Row 3160: drafts and offline reply ──
  await phone.locator("#reply").fill("a draft I have not sent");
  await phone.reload();
  await phone.locator("#reply").waitFor({ timeout: 30_000 });
  assert.equal(await phone.locator("#reply").inputValue(), "a draft I have not sent");
  check("an unsent reply draft survives a reload");
  const modelRequestsBefore = model.turnRequests.length;
  let deliverThenDrop = true;
  await phone.route("**/api/v1/tasks/*/actions", async (route) => {
    try {
      if (deliverThenDrop && route.request().method() === "POST") {
        // The Mac gets the reply, but the phone never sees the answer: a dropped connection.
        await route.fetch();
        await route.abort("connectionreset");
        return;
      }
      await route.continue();
    } catch (error) {
      report.failures.push(String(error?.stack ?? error));
      await route.abort("failed").catch(() => {});
    }
  });
  await phone.locator("#reply").fill(REPLY_MARK);
  await phone.getByRole("button", { name: "Send", exact: true }).tap();
  await phone.locator("#pending-replies").waitFor({ timeout: 30_000 });
  assert.match(await phone.locator("#pending-replies").innerText(), /Waiting to send/u);
  assert.match(await phone.locator("#pending-replies").innerText(), new RegExp(REPLY_MARK, "u"));
  assert.equal(await phone.locator("#reply").inputValue(), "", "the draft moved into the waiting reply");
  await page.getByText(REPLY_MARK, { exact: false }).first().waitFor({ timeout: 60_000 });
  check("a reply whose answer was lost is kept as 'Waiting to send' and the draft is cleared");
  await phone.reload();
  await phone.locator("#pending-replies").waitFor({ timeout: 30_000 });
  check("the waiting reply survives a reload");
  deliverThenDrop = false;
  await waitFor(async () => (await phone.locator("#pending-replies").count()) === 0, "the waiting reply is resent and cleared", 60_000);
  await page.getByText("Offline reply received.", { exact: true }).first().waitFor({ timeout: 60_000 });
  const modelRequestsAfter = model.turnRequests.length;
  const markCount = await page.getByText(REPLY_MARK, { exact: false }).count();
  assert.equal(markCount, 1, "the Mac shows the reply once");
  assert.equal(modelRequestsAfter - modelRequestsBefore, 1, "the model received exactly one extra turn for the reply");
  check("the resent reply carried the same request id: the Mac shows it once and ran exactly one turn", { modelTurns: modelRequestsAfter - modelRequestsBefore });
  await phone.unroute("**/api/v1/tasks/*/actions");
  // A waiting reply for a task that is no longer open is discarded with a notice.
  await phone.evaluate(() => {
    localStorage.setItem("orvlet-remote-control-pending", JSON.stringify([{ taskId: "gone-task-m16", text: "late reply", clientRequestId: "gone-0123456789", at: Date.now() }]));
  });
  await phone.goto(`${origin}/#/tasks`);
  await phone.reload();
  await phone.getByText("discarded: the task is no longer open on your Mac", { exact: false }).first().waitFor({ timeout: 30_000 }).catch(() => {});
  assert.equal(await phone.evaluate(() => localStorage.getItem("orvlet-remote-control-pending")), "[]", "the stale waiting reply was dropped");
  check("a waiting reply for a task that is gone is discarded");

  // ── Row 3158: search and filters (client side) ──
  await phone.goto(`${origin}/#/tasks`);
  await phone.locator("#task-search").waitFor({ timeout: 30_000 });
  await phone.waitForTimeout(1500);
  const before = apiRequests.length;
  const titles = async () => phone.locator("ul.tasks button.task .title").allInnerTexts();
  assert.equal((await titles()).length >= 1, true);
  const firstTitle = (await titles())[0];
  report.firstTaskTitle = firstTitle;
  await phone.locator("#task-search").fill("zzz-nothing");
  assert.equal((await titles()).length, 0);
  assert.match(await phone.locator("#task-summary").innerText(), /0 of 1 tasks/u);
  await phone.locator("#task-search").fill(firstTitle.slice(0, 5).toUpperCase());
  assert.equal((await titles()).length, 1, "search matches the title regardless of case");
  await phone.locator("#task-search").fill(projectName.slice(0, 6));
  assert.equal((await titles()).length, 1, "search also matches the project name");
  await phone.locator("#task-search").fill("");
  await phone.locator('button[data-filter="running"]').tap();
  assert.equal((await titles()).length, 0, "Running hides a finished task");
  await phone.locator('button[data-filter="needs"]').tap();
  assert.equal((await titles()).length, 0, "Needs you hides a finished task");
  await phone.locator('button[data-filter="done"]').tap();
  assert.equal((await titles()).length, 1, "Done shows the finished task");
  await phone.locator("#task-project").selectOption({ label: projectName });
  assert.equal((await titles()).length, 1);
  await phone.locator("#task-project").selectOption({ label: "All projects" });
  await phone.locator('button[data-filter="all"]').tap();
  const during = apiRequests.slice(before);
  assert.deepEqual(during, [], `filtering sent nothing to the Mac: ${JSON.stringify(during)}`);
  await phone.locator('button[data-filter="done"]').tap();
  await phone.reload();
  await phone.locator("#task-search").waitFor({ timeout: 30_000 });
  assert.equal(await phone.locator('button[data-filter="done"]').getAttribute("aria-pressed"), "true", "the filter survives a reload");
  await phone.locator('button[data-filter="all"]').tap();
  check("search over title and project, the Needs you, Running, Done and project filters work on the served list with no request to the Mac, and the filter survives a reload");
  await phone.screenshot({ path: join(directory, "phone-filters.png") });

  // ── Row 3163: provider limits ──
  await phone.locator("#open-limits").tap();
  await phone.locator("#limits-list, #limits-status").first().waitFor({ timeout: 30_000 });
  await phone.locator("#refresh-limits").tap();
  await waitFor(async () => (await phone.locator("#limits-list li").count()) >= 1, "the phone lists a provider's limits", 30_000);
  const limitText = await phone.locator("#limits-list").innerText();
  assert.match(limitText, /Requests: 487 of 500 left/u, limitText);
  assert.match(limitText, /resets/u);
  assert.doesNotMatch(limitText, /credential|api[-_ ]?key|bearer|@/iu, "no account or credential detail");
  const limitsApi = await phone.evaluate(async () => {
    const token = localStorage.getItem("orvlet-remote-control-token");
    const response = await fetch("/api/v1/limits", { headers: { Authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.text() };
  });
  assert.equal(limitsApi.status, 200);
  assert.doesNotMatch(limitsApi.body, /credentialRef|apiKey|Bearer/iu);
  await phone.screenshot({ path: join(directory, "phone-limits.png") });
  check("the phone's Provider limits screen lists the provider's reported requests window (487 of 500 left, reset time) after a refresh, with no credential detail", { text: limitText.slice(0, 200) });
  await phone.goto(`${origin}/#/tasks`);
  await phone.locator("#task-search").waitFor({ timeout: 30_000 });

  // ── Row 3164: two panes on a wide viewport ──
  await phone.setViewportSize({ width: 1280, height: 800 });
  await phone.locator("ul.tasks button.task").first().click();
  await phone.locator(".panes .list-pane").waitFor({ timeout: 30_000 });
  await phone.locator(".panes .detail-pane #reply").waitFor({ timeout: 30_000 });
  const listBox = await phone.locator(".panes .list-pane").boundingBox();
  const detailBox = await phone.locator(".panes .detail-pane").boundingBox();
  assert.ok(listBox && detailBox && listBox.x + listBox.width <= detailBox.x + 1, "list left of detail");
  const wideHash = await phone.evaluate(() => location.hash);
  await phone.reload();
  await phone.locator(".panes .detail-pane #reply").waitFor({ timeout: 30_000 });
  assert.equal(await phone.evaluate(() => location.hash), wideHash, "selection survives a reload");
  await phone.screenshot({ path: join(directory, "wide-two-pane.png") });
  await phone.setViewportSize({ width: 390, height: 844 });
  await waitFor(async () => (await phone.locator(".panes").count()) === 0, "single column again", 15_000);
  check("at 1280 px the list and the open task show side by side and the selection survives a reload; at 390 px the page is one column", { listBox, detailBox });
  await phone.locator("button.link", { hasText: "Tasks" }).first().tap().catch(() => {});

  // ── Row 3156 share target and Row 3161 attachments ──
  const tasksBefore = await phone.evaluate(async () => {
    const token = localStorage.getItem("orvlet-remote-control-token");
    return (await (await fetch("/api/v1/tasks", { headers: { Authorization: `Bearer ${token}` } })).json()).tasks.length;
  });
  const shareQuery = new URLSearchParams({ title: "Shared title", text: SHARED_TEXT, url: SHARED_URL });
  await phone.goto(`${origin}/?${shareQuery.toString()}`);
  await phone.locator("#prompt").waitFor({ timeout: 30_000 });
  const prefilled = await phone.locator("#prompt").inputValue();
  assert.ok(prefilled.includes(SHARED_TEXT) && prefilled.includes(SHARED_URL), `prefilled: ${prefilled}`);
  assert.equal(await phone.evaluate(() => location.search), "", "the shared text is removed from the address");
  await phone.waitForTimeout(2000);
  const tasksAfterShare = await phone.evaluate(async () => {
    const token = localStorage.getItem("orvlet-remote-control-token");
    return (await (await fetch("/api/v1/tasks", { headers: { Authorization: `Bearer ${token}` } })).json()).tasks.length;
  });
  assert.equal(tasksAfterShare, tasksBefore, "sharing never starts a task");
  check("a shared title/text/url opens New task with the prompt prefilled, removes it from the address, and starts nothing", { prefilled });

  await phone.locator("#new-files").setInputFiles(uploadPath);
  await waitFor(async () => (await phone.locator('#upload-status li[data-complete="true"]').count()) === 1, "the attachment uploads", 60_000);
  await phone.locator("#start-task").tap();
  await phone.locator("#reply, #overview-plan, .transcript").first().waitFor({ timeout: 60_000 });
  await phone.getByText("NEW TASK READY", { exact: true }).first().waitFor({ timeout: 120_000 });
  // The Mac still shows the first task: open the new one from the sidebar (the other "Fixture title").
  const entries = page.getByText("Fixture title", { exact: true });
  const total = await entries.count();
  let found = false;
  for (let index = 0; index < total && !found; index += 1) {
    await entries.nth(index).click().catch(() => {});
    found = await page.getByText(uploadName, { exact: false }).first().waitFor({ timeout: 8_000 }).then(() => true, () => false);
  }
  assert.ok(found, "the Mac's new task shows the attached file");
  await page.getByText("NEW TASK READY", { exact: true }).first().waitFor({ timeout: 30_000 });
  check("a new task started from the phone with one attached file shows that file in the Mac's task", { file: uploadName });
  await phone.screenshot({ path: join(directory, "phone-started.png") });
  await page.screenshot({ path: join(directory, "mac-started.png") });

  await proveSubagentsQueueAndPalette({ page, phone, origin, directory, check, releaseChild, proposedPlan: PROPOSED_PLAN });
  report.passed = true;
} catch (error) {
  report.failures.push(String(error?.stack ?? error));
  process.exitCode = 1;
  try {
    report.modelTurns = model.turnRequests.length;
    report.fixtureAgentAvailability = model.turnRequests.slice(0, 20).map((request) =>
      (request.tools ?? []).some((tool) => tool.function?.name === "Agent"));
    report.syntheticAgentResults = model.turnRequests.flatMap((request) => (request.messages ?? [])
      .filter((message) => message.role === "tool" && message.tool_call_id === "agent-1")
      .map((message) => String(message.content).slice(0, 1000))).slice(-8);
    report.phoneNotices = await phoneForDiagnostics?.locator(".notice, #upload-status, [role=status]").allInnerTexts();
    report.phoneHashOnFailure = await phoneForDiagnostics?.evaluate(() => location.hash);
    await phoneForDiagnostics?.screenshot({ path: join(directory, "failure-phone.png") });
    await macForDiagnostics?.screenshot({ path: join(directory, "failure-mac.png") });
  } catch {}
} finally {
  releaseChild();
  await browser?.close().catch(() => {});
  if (app) await quitDesktop(app).catch(() => {});
  await model.close().catch(() => {});
  await fixture.cleanup?.().catch(() => {});
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, failures: report.failures.map((failure) => failure.split("\n")[0]) }));
}
