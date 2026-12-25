import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const fixture = await createAcpHome(1);
const directory = fixture.home;
const withFollower = process.env.ORVLET_KNOWLEDGE_SECOND_HOST === "1";
const source = join(fixture.workspace, ("Watched source " + String.fromCodePoint(0x6587)));
const file = join(source, "notes.md");
const knowledge = join(directory, ".orvlet/v2/knowledge");
const requests = [];
let refuseEmbeddings = false;
const server = createServer(async (request, response) => {
  try {
    let body = "";
    for await (const bytes of request) body += bytes.toString();
    assert.equal(request.url, "/v1/embeddings");
    const input = JSON.parse(body);
    requests.push(input);
    response.setHeader("Content-Type", "application/json");
    if (refuseEmbeddings) {
      response.writeHead(503).end(JSON.stringify({ error: { message: "Fixture encoder unavailable" } }));
      return;
    }
    response.end(JSON.stringify({ data: input.input.map((text, index) => ({
      index, embedding: [text.length / 1000, 1, 0.25],
    })) }));
  } catch (error) {
    response.writeHead(500).end(JSON.stringify({ error: { message: String(error) } }));
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
await mkdir(source, { recursive: true });
await mkdir(knowledge, { recursive: true });
await writeFile(file, "Initial persisted source content\n");
await writeFile(join(knowledge, "collections-v1.json"), JSON.stringify({
  schemaVersion: 1, embedding: { baseUrl: endpoint, model: "fixture-encoder" }, collections: [],
}));
await writeFile(join(directory, ".orvlet/v2/setting.json"), JSON.stringify({
  chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true,
  lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
  recentProjects: [fixture.workspace],
}));
const report = { directory, windows: withFollower ? 2 : 1, scope: "Source Electron Settings and normal Local Host knowledge service; real filesystem notifications and scripted loopback embedding transport, not model-quality acceptance", checks: [], errors: [] };
const logs = [];
let app, page, pid;
function kill() {
  if (!pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
}
const watchdog = setTimeout(kill, 180_000);
process.once("exit", kill);
async function until(predicate, label) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(50);
  }
  throw new Error(`Timed out: ${label}`);
}
async function launch() {
  app = await _electron.launch({ executablePath: require("electron"), args: [
    "--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop/out/main/index.js"),
  ], env: { ...fixture.env, ORVLET_DESKTOP_HOME_DIR: directory,
    ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
    ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
    ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet knowledge Host acceptance ${process.pid}`,
    ORVLET_HOME: join(directory, ".orvlet"), LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8",
  }, timeout: 45_000 });
  pid = app.process().pid;
  app.process().stdout.on("data", (data) => logs.push(String(data)));
  app.process().stderr.on("data", (data) => logs.push(String(data)));
  page = await app.firstWindow();
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("task-settings-button").waitFor({ timeout: 45_000 });
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Knowledge", exact: true }).click();
  await page.getByLabel("New collection name", { exact: true }).waitFor();
}
try {
  console.log("Knowledge Host acceptance directory:", directory);
  await launch();
  await page.getByLabel("New collection name", { exact: true }).fill("Host watch acceptance");
  if (withFollower) {
    await page.getByRole("combobox", { name: "Collection scope", exact: true }).click();
    await page.getByRole("option", { name: "All projects", exact: true }).click();
  }
  await page.getByRole("button", { name: "New collection", exact: true }).click();
  await page.getByLabel("Add a path to Host watch acceptance", { exact: true }).fill(source);
  let card = page.getByRole("region", { name: "Knowledge collection Host watch acceptance", exact: true });
  await card.getByRole("button", { name: "Add path to Host watch acceptance", exact: true }).click();
  const config = JSON.parse(await readFile(join(knowledge, "collections-v1.json"), "utf8"));
  const id = config.collections.find((item) => item.name === "Host watch acceptance").id;
  const indexPath = join(knowledge, "indexes", `${id}.json`);
  const index = async () => JSON.parse(await readFile(indexPath, "utf8").catch(() => "null"));
  const hasText = async (text) => (await index())?.files.some((item) => item.chunks.some((chunk) => chunk.text.includes(text)));
  await until(() => hasText("Initial persisted"), "initial Host index");
  await card.getByRole("button", { name: `Watch ${source}`, exact: true }).click();
  await card.getByText("Watching for changes", { exact: false }).waitFor();
  const beforeKeyword = requests.length;
  await writeFile(file, "Keyword refresh through actual Host\n");
  await until(() => hasText("Keyword refresh"), "keyword refresh");
  assert.equal(requests.length, beforeKeyword);
  report.checks.push("Explicit Watch reaches actual Host; keyword refresh sends no embeddings request");

  let follower, followerCard, followerRefresh;
  if (withFollower) {
    const opened = app.waitForEvent("window");
    await app.evaluate(({ Menu }) => {
      const all = [];
      const visit = (menu) => { for (const item of menu.items) { all.push(item); if (item.submenu) visit(item.submenu); } };
      visit(Menu.getApplicationMenu());
      const item = all.find((candidate) => /^New Window$/iu.test(candidate.label));
      if (!item) throw new Error("The application's New Window command is unavailable.");
      item.click();
    });
    follower = await opened;
    follower.on("pageerror", (error) => report.errors.push(error.message));
    await follower.getByTestId("task-settings-button").waitFor({ timeout: 45_000 });
    await follower.getByTestId("task-settings-button").click();
    await follower.getByRole("button", { name: "Knowledge", exact: true }).click();
    followerCard = follower.getByRole("region", { name: "Knowledge collection Host watch acceptance", exact: true });
    await followerCard.getByText("another window", { exact: false }).first().waitFor();
    followerRefresh = await followerCard.getByText("Last successful source refresh:", { exact: false }).innerText();
    // Locale display has second precision; keep the observed refresh distinguishable.
    await delay(1100);
  }

  await card.getByRole("button", { name: "Enable automatic embeddings…", exact: true }).click();
  const consent = page.getByRole("alertdialog");
  await consent.getByText(endpoint, { exact: false }).waitFor();
  await consent.getByRole("button", { name: "Authorize automatic embeddings", exact: true }).click();
  await card.getByText("Automatic embeddings authorized for the current provider", { exact: true }).waitFor();
  await until(async () => (await index())?.files[0]?.chunks.every((chunk) => chunk.vector), "authorized vectors");
  const replacement = join(source, "atomic.tmp");
  await writeFile(replacement, "Authorized changed passage from atomic save\n");
  await rename(replacement, file);
  await until(() => hasText("Authorized changed passage"), "atomic save and embedding");
  assert.ok(requests.some((input) => input.input.some((text) => text.includes("Authorized changed passage"))));
  assert.ok((await index()).files[0].chunks.every((chunk) => chunk.vector));
  report.checks.push("Explicit endpoint/model consent permits changed-passage embeddings through actual Host");
  if (followerCard) {
    await until(async () => (await followerCard.getByText("Last successful source refresh:", { exact: false }).innerText()) !== followerRefresh, "other already-open Host receives refreshed snapshot");
    report.checks.push("A second actual Local Host receives successful refresh state without reopening Settings");
    // Prevent publication only in this disposable profile, preserving its accepted index.
    // No source event is sent until the follower has its own terminal Reindex failure.
    const savedIndex = `${indexPath}.fixture-backup`;
    await rename(indexPath, savedIndex);
    await mkdir(indexPath);
    try {
      await followerCard.getByRole("button", { name: "Reindex Host watch acceptance", exact: true }).click();
      await followerCard.getByText("EISDIR", { exact: false }).waitFor();
    } finally {
      await rm(indexPath, { recursive: true });
      await rename(savedIndex, indexPath);
    }
    // An unchanged successful receipt must not erase the local failure.
    await delay(2200);
    await followerCard.getByText("EISDIR", { exact: false }).waitFor();
    await writeFile(file, "Owner refresh after follower manual publication failure\n");
    await until(() => hasText("Owner refresh after follower"), "owner recovery after follower manual failure");
    await followerCard.getByText("EISDIR", { exact: false }).waitFor({ state: "hidden" });
    report.checks.push("A newer owner refresh clears the other Host's older manual Reindex failure; old receipt heartbeats retain it");
  }

  const retained = await readFile(indexPath, "utf8");
  refuseEmbeddings = true;
  await writeFile(file, "Encoder failure must retain prior complete snapshot\n");
  await card.getByText("Automatic embeddings failed", { exact: false }).waitFor();
  if (followerCard) await followerCard.getByText("Automatic embeddings failed", { exact: false }).waitFor();
  assert.equal(await readFile(indexPath, "utf8"), retained);
  const failedCalls = requests.length;
  await delay(2500);
  assert.equal(requests.length, failedCalls);
  report.checks.push("Encoder failure retains snapshot, is visible, and does not retry on its own");
  refuseEmbeddings = false;
  await card.getByRole("button", { name: "Retry refresh", exact: true }).click();
  await until(() => hasText("Encoder failure must retain"), "explicit retry");
  report.checks.push("Explicit Retry refresh recovers through normal Host routing");
  if (followerCard) {
    await followerCard.getByText("Automatic embeddings failed", { exact: false }).waitFor({ state: "hidden" });
    report.checks.push("Other already-open Host receives owner failure and recovery, without a manual refresh");
    await page.close();
    page = follower;
    card = followerCard;
    await until(async () => !(await card.innerText()).includes("another window") && (await card.innerText()).includes("Watching for changes"), "second Host takes over after owner window closes");
    await writeFile(file, "Encoder failure must retain prior complete snapshot after owner takeover\n");
    await until(() => hasText("after owner takeover"), "new owner indexes actual file event");
    report.checks.push("Closing the owner window hands watching to the surviving Host, which indexes the next edit");
  }

  await card.getByRole("button", { name: "Inspect passages", exact: true }).click();
  await page.getByRole("button", { name: file, exact: true }).click();
  await page.getByText("Encoder failure must retain prior complete snapshot", { exact: false }).waitFor();
  await page.keyboard.press("Escape");
  await card.getByRole("button", { name: `Pause watching ${source}`, exact: true }).click();
  const paused = await readFile(indexPath, "utf8");
  const pausedCalls = requests.length;
  await writeFile(file, "Paused source stays manual\n");
  await delay(1200);
  assert.equal(await readFile(indexPath, "utf8"), paused);
  assert.equal(requests.length, pausedCalls);
  report.checks.push("Inspector reads actual Host snapshot; Pause stops refresh and embedding dispatch");
  await page.screenshot({ path: join(directory, "knowledge-host.png"), fullPage: true });
  await card.getByRole("button", { name: `Watch ${source}`, exact: true }).click();
  await until(() => hasText("Paused source stays manual"), "resumed source catches up");
  await card.getByRole("button", { name: `Remove ${source}`, exact: true }).click();
  await until(async () => (await index())?.files.length === 0, "removed last watched source clears indexed passages");
  const afterRemoval = JSON.parse(await readFile(join(knowledge, "collections-v1.json"), "utf8"));
  assert.deepEqual(afterRemoval.collections.find((item) => item.id === id).sources, []);
  report.checks.push("Removing the last watched source clears its indexed passages through actual Host");
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  await page?.screenshot({ path: join(directory, "failure.png"), fullPage: true }).catch(() => {});
  await writeFile(join(directory, "failure-ui.txt"), await page?.locator("body").innerText().catch(() => "") ?? "");
  process.exitCode = 1;
} finally {
  await app?.close().catch(() => {});
  kill(); clearTimeout(watchdog); process.removeListener("exit", kill);
  await new Promise((resolve) => server.close(resolve));
  await writeFile(join(directory, "receipt.json"), JSON.stringify({ ...report, embeddingRequests: requests.length }, null, 2));
  await writeFile(join(directory, "desktop.log"), logs.join(""));
  console.log("Receipt:", join(directory, "receipt.json"));
}
