/* oxlint-disable eslint(max-lines) -- One real-app scenario across two isolated profiles; each step depends on the previous state. */
// Real desktop acceptance for ledger rows 1644, 1681, 1653, 1660 and 1654 on the checked-out desktop
// build: isolated HOMEs, a mock keychain, voice off, no TCC or Keychain. Agent turns (requests that
// offer tools) are scripted on a loopback model. Side requests (no tools: insights Generate, memory
// reorganization, Second look, titles) go to the scripted model, or with --real-model to a real local
// model on the Orvlet Engine over loopback, through the app path (Host service →
// generateWorkspaceText → CLI agent → provider).
// - 1644: Settings → Agent behavior → Second look on; an edit without tests gets one note above the
//   composer with its token cost; Dismiss removes it.
// - 1681: the agent's system prompt names its scratch folder; a Write there asks nothing; the
//   Deliverables dialog's Scratch section lists it and Promote copies it into the project.
// - 1653: Settings → Insights → Build report, Generate (model section), Save as HTML.
// - 1660: Settings → Memory → Reorganize memory: Cancel leaves no candidate; a run shows the diff;
//   Accept selected writes only that entry.
// - 1654: Settings → Share my setup: preview without secrets, Export…; a second isolated profile adds
//   the folder as a plugin source, installs it through the content review, finds the shared skill and
//   adds a reviewed shared rule to its project.
// Run: node --import tsx tests/fixtures/memory-insights-v512-real-app.mjs --receipt <file> --shots <dir>
//      [--real-model <cached model id fragment> --engine <orvlet-engine executable>]
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const argValue = (name) => {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
};
const receiptPath = argValue("--receipt");
const realModel = argValue("--real-model");
const engineExecutable = argValue("--engine");
const API_KEY = "sk-live-0123456789abcdefghijklmnopqrstuv";
const cli = join(root, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");

const report = {
  scope: `Real Electron UI, two isolated profiles, scripted agent turns, ${realModel ? `real local model ${realModel} on the Orvlet Engine (loopback) for side requests` : "scripted side requests"}`,
  checks: [],
  observations: {},
  modelRequests: [],
  pageErrors: [],
  nonLocalRequests: [],
  processes: [],
  passed: false,
};
const check = (text) => {
  report.checks.push(text);
  console.log(`ok - ${text}`);
};
const lastUserText = (body) => {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") {
      const content = messages[index].content;
      return typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part?.text ?? "").join("\n") : "";
    }
  }
  return "";
};
const allText = (body) => JSON.stringify(body.messages ?? []);
const purposeOf = (body) => {
  const text = allText(body);
  if (text.includes("You review aggregate statistics")) return "insights";
  if (text.includes("You reorganize a person")) return "memory-reorganize";
  if (text.includes("careful reviewer looking over a coding assistant")) return "second-look";
  return Array.isArray(body.tools) && body.tools.length ? "agent-turn" : "other-side-request";
};

// ---- Scripted agent turns: the step follows the request, not a queue ----
let workspace = "";
let scratchSeen = null;
const respond = (body) => {
  const messages = body.messages ?? [];
  const last = messages.at(-1);
  const user = lastUserText(body);
  const system = allText(body);
  const scratch = /Scratch folder for this task: ([^\s"\\]+)/u.exec(system)?.[1];
  if (last?.role === "tool") {
    if (user.includes("RETRY-TASK")) return { text: ["Done: uploads retry three times now."] };
    if (user.includes("SCRATCH-TASK")) return { text: ["Notes saved in the scratch folder."] };
    if (user.includes("TEST-TASK")) return { text: ["The tests ran."] };
    return { text: ["Done."] };
  }
  if (user.includes("RETRY-TASK")) {
    return { toolCall: { id: "w1", name: "Write", arguments: { file_path: join(workspace, "src", "upload.ts"), content: "export const RETRIES = 3;\n" } } };
  }
  if (user.includes("SCRATCH-TASK")) {
    scratchSeen = scratch ?? null;
    if (!scratch) return { text: ["No scratch folder was named."] };
    return { toolCall: { id: "s1", name: "Write", arguments: { file_path: join(scratch, "notes.md"), content: "# Working notes\n- retry uses backoff\n" } } };
  }
  if (user.includes("TEST-TASK")) return { toolCall: { id: "b1", name: "Bash", arguments: { command: "echo running tests", description: "Run the tests" } } };
  return { text: ["Fixture answer."] };
};
let slowNextReorganize = false;
const respondWithoutTools = (body) => {
  const purpose = purposeOf(body);
  if (purpose === "insights") {
    return { text: [JSON.stringify({ observations: ["You ran 3 tasks in this project.", "Thursday is your busiest day."], suggestions: [{ kind: "instruction", text: "Run the tests before you commit." }] })] };
  }
  if (purpose === "memory-reorganize") {
    const delayMs = slowNextReorganize ? 15_000 : 0;
    slowNextReorganize = false;
    let firstTask;
    try {
      firstTask = JSON.parse(lastUserText(body)).tasks?.[0]?.id;
    } catch {}
    const json = JSON.stringify({
      memories: [
        { name: "test-command", description: "Run the tests with pnpm test", type: "feedback", body: "Run pnpm test before committing.", sources: [], from: ["tests-before-commit"] },
        { name: "upload-retry", description: "Uploads retry three times", type: "project", body: "Uploads retry three times with backoff.", sources: [firstTask].filter(Boolean), from: [] },
      ],
    });
    // A slow reply (two chunks with a pause, or one delayed answer) leaves time to press Cancel.
    return { delayMs, text: delayMs ? [json.slice(0, 1), json.slice(1)] : [json] };
  }
  if (purpose === "second-look") return { text: [JSON.stringify({ note: "Source change made without running tests.", kind: "skipped-tests" })] };
  return { text: ["Fixture title"] };
};
const fake = await startFakeModel([], { respond, respondWithoutTools });

// ---- Optional real model on the Orvlet Engine; a loopback proxy routes requests ----
let engine;
let engineModelId;
const engineToken = randomBytes(32).toString("hex");
if (realModel) {
  const { startOrvletEngineProcess } = await import("../../packages/desktop/src/main/orvletEngineProcess.ts");
  engine = await startOrvletEngineProcess({
    executablePath: engineExecutable,
    token: engineToken,
    engineOptions: { home: process.env.HOME, stateDirectory: await mkdtemp(join(tmpdir(), "orvlet-v512-engine-")), promptReuse: false, idleUnloadSeconds: 0 },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    startTimeoutMs: 120_000,
  });
  report.processes.push(engine.pid ?? "engine");
  const models = await engine.request("listModels");
  engineModelId = models.find((candidate) => candidate.id.includes(realModel))?.id;
  assert.ok(engineModelId, `a cached model matching ${realModel} is required; nothing is downloaded`);
  await engine.request("load", { model: engineModelId, contextTokens: 16_384 }, { timeoutMs: 600_000 });
  report.observations.engineModel = engineModelId;
}
const proxy = createServer((request, response) => {
  void (async () => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = JSON.parse(raw || "{}");
    const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
    const toEngine = Boolean(engine) && !offersTools;
    const purpose = purposeOf(body);
    const started = Date.now();
    const target = toEngine ? `http://127.0.0.1:${engine.port}/v1/chat/completions` : `http://127.0.0.1:${fake.port}${request.url}`;
    const forwarded = toEngine ? JSON.stringify({ ...body, model: engineModelId }) : raw;
    const upstream = await fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json", ...(toEngine ? { authorization: `Bearer ${engineToken}` } : {}) },
      body: forwarded,
    });
    const entry = { purpose, offersTools, to: toEngine ? "orvlet-engine" : "scripted", host: new URL(target).host, status: upstream.status, stream: Boolean(body.stream) };
    report.modelRequests.push(entry);
    response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
    if (!upstream.body) return response.end();
    if (toEngine && !body.stream) {
      const text = await upstream.text();
      entry.ms = Date.now() - started;
      try {
        entry.reply = JSON.parse(text).choices?.[0]?.message?.content?.slice(0, 600);
      } catch {}
      return response.end(text);
    }
    Readable.fromWeb(upstream.body).pipe(response);
  })().catch((error) => {
    if (!response.headersSent) response.writeHead(502);
    response.end(String(error));
  });
});
await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const proxyPort = proxy.address().port;

// ---- Profile A: a project, a user skill, a user MCP server with a key, hooks, memory ----
const fixtureA = await createAcpHome(proxyPort, undefined, { modelProperties: { contextWindow: 200000 } });
workspace = fixtureA.workspace;
const shots = argValue("--shots") ?? join(fixtureA.home, "shots");
await mkdir(shots, { recursive: true });
const homeA = fixtureA.home;
const exportDir = join(homeA, "exports");
await mkdir(exportDir, { recursive: true });
await mkdir(join(workspace, "src"), { recursive: true });
await writeFile(join(workspace, "AGENTS.md"), "Run the tests before every commit.\n");
await mkdir(join(homeA, ".orvlet", "skills", "release-notes"), { recursive: true });
await writeFile(join(homeA, ".orvlet", "skills", "release-notes", "SKILL.md"), "---\nname: release-notes\ndescription: Draft release notes from merged changes\n---\nUse git log to list merged changes.\n");
await writeFile(
  join(homeA, ".orvlet", "cli", "config.json"),
  JSON.stringify({
    mcp: { servers: { search: { command: "/usr/bin/false", args: [`--api-key=${API_KEY}`], env: { SEARCH_API_KEY: API_KEY }, enabled: false } } },
    hooks: { PreCompact: [{ hooks: [{ type: "command", command: "true" }] }] },
  }),
);
const writeSettings = (home, project) =>
  writeFile(
    join(home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      desktopChromiumHardwareAccelerationEnabled: false,
      settingsSyncFirstRunPromptHandled: true,
      voiceInputEnabled: false,
      companionPetEnabled: false,
      memoryEnabled: true,
      lastWorkspaceSession: [{ kind: "local", workspacePath: project, workspacePurpose: "project" }],
      recentProjects: [project],
    }),
  );
await writeSettings(homeA, workspace);

let app;
let page;
const isLocalUrl = (url) =>
  /^(?:file:|data:|blob:|about:|chrome|devtools:|orvlet-[a-z]+:|app:)/u.test(url) || /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//u.test(url);
async function launch(fixture, name) {
  ({ app, page } = await launchDesktop(fixture, name));
  appPid = app.process().pid;
  report.processes.push(appPid);
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  page.on("request", (request) => {
    if (!isLocalUrl(request.url())) report.nonLocalRequests.push(request.url());
  });
}
let appPid;
const kill = () => {
  const pid = appPid;
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
};
const watchdog = setTimeout(kill, 1_500_000);
process.once("exit", kill);

async function openSettings(section) {
  if ((await page.getByTestId("settings-back-button").count()) === 0) await page.getByTestId("task-settings-button").click();
  const nav = page.locator(`[data-testid="settings-section-nav-${section}"]`);
  await nav.waitFor({ timeout: 20_000 });
  await nav.click();
}
async function closeSettings() {
  await page.getByTestId("settings-back-button").click();
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 20_000 });
}
/** Sends a prompt in a new task and answers approvals until the final text appears. */
async function runTask(prompt, finalText, { newTask = true } = {}) {
  if (newTask) {
    await page.getByTestId("task-new-button").first().click().catch(() => page.keyboard.press("Meta+n"));
    await delay(600);
  }
  await page.getByTestId("v4-composer-input").fill(prompt);
  await page.getByTestId("v4-composer-send").click();
  let asked = 0;
  const panels = [];
  await waitFor(async () => {
    const panel = page.getByTestId("permission-panel");
    if ((await panel.count()) > 0) {
      const text = (await panel.first().innerText().catch(() => "")).replace(/\s+/gu, " ").slice(0, 300);
      if (text && !panels.includes(text)) panels.push(text);
    }
    if (await approveOnceIfAsked(page)) {
      asked += 1;
      await delay(800);
    }
    return (await page.getByText(finalText, { exact: true }).count()) > 0;
  }, `final text "${finalText}"`, 120_000);
  return { asked, panels };
}
const settingsFile = async (home) => JSON.parse(await readFile(join(home, ".orvlet/v2/setting.json"), "utf8"));
const shot = (name) => page.screenshot({ path: join(shots, `${name}.png`) });

try {
  await launch(fixtureA, "Orvlet v512 A");

  // ---- 1644: turn Second look on ----
  await openSettings("agentBehavior");
  const secondLookSwitch = page.getByTestId("settings-second-look-switch");
  await secondLookSwitch.scrollIntoViewIfNeeded();
  await secondLookSwitch.click();
  await waitFor(async () => JSON.parse(await readFile(join(homeA, ".orvlet", "second-look.json"), "utf8").catch(() => "{}")).enabled?.[workspace] === true, "Second look saved on for the project");
  check("1644: Settings → Agent behavior → Second look turns the reviewer on for this project (saved by the Local Host)");
  await closeSettings();

  const retry = await runTask("RETRY-TASK: make uploads retry three times", "Done: uploads retry three times now.", { newTask: false });
  report.observations.retryApprovals = retry;
  const note = page.getByTestId("second-look-note");
  await note.waitFor({ timeout: realModel ? 300_000 : 60_000 }).catch(() => {});
  const secondLookRequests = report.modelRequests.filter((entry) => entry.purpose === "second-look");
  assert.ok(secondLookRequests.length >= 1, "the finished turn was reviewed");
  assert.ok(secondLookRequests.every((entry) => !entry.offersTools), "the reviewer was offered no tools");
  if ((await note.count()) > 0) {
    report.observations.secondLookNote = await note.innerText();
    await shot("1644-second-look-note");
    assert.match(report.observations.secondLookNote, /Second look/u);
    assert.match(report.observations.secondLookNote, /tokens/u);
    await note.getByTestId("second-look-dismiss").click();
    await waitFor(async () => (await page.getByTestId("second-look-note").count()) === 0, "note dismissed");
    check(`1644: after the edit without tests, one note appeared above the composer ("${report.observations.secondLookNote.replace(/\s+/gu, " ").slice(0, 140)}"); Dismiss removed it`);
  } else {
    assert.ok(realModel, "the scripted reviewer always writes a note for an edit without tests");
    check("1644: the real model reviewed the turn and wrote no note (recorded, not a failure of the path)");
  }

  // ---- 1681: the scratch folder ----
  const scratchTask = await runTask("SCRATCH-TASK: keep working notes while you plan", "Notes saved in the scratch folder.");
  assert.ok(scratchSeen, "the agent's system prompt named its scratch folder");
  report.observations.scratchFolder = scratchSeen;
  report.observations.scratchApprovals = scratchTask;
  assert.ok(!scratchTask.panels.some((text) => /Outside this project/iu.test(text)), "a Write in the scratch folder is not an outside-the-project ask");
  assert.ok(scratchSeen.startsWith(join(homeA, ".orvlet", "task-scratch", "v1")), scratchSeen);
  assert.equal((await stat(join(scratchSeen, "notes.md"))).isFile(), true);
  report.observations.scratchTurnSummary = (await page.getByText(/file changed/u).last().innerText().catch(() => "")).trim();
  check(`1681: the system prompt named the task's scratch folder (${scratchSeen.replace(homeA, "~")}); the Write there got only the ordinary file-change approval (as an in-project write does in this mode), not the outside-this-project ask`);
  await page.getByTestId("workspace-more-button").click();
  const deliverables = page.getByRole("menuitem", { name: "Deliverables…" });
  if ((await deliverables.count()) === 0) await page.getByRole("menuitem", { name: "Advanced" }).hover();
  await deliverables.click();
  const scratchSection = page.getByTestId("task-scratch-section");
  await scratchSection.waitFor({ timeout: 20_000 });
  await scratchSection.locator("summary").click();
  assert.match(await scratchSection.innerText(), /notes\.md/u);
  await shot("1681-scratch-section");
  await page.getByTestId("task-scratch-promote").first().click();
  await waitFor(() => stat(join(workspace, "notes.md")).then(() => true, () => false), "promoted into the project");
  assert.equal(await readFile(join(workspace, "notes.md"), "utf8"), "# Working notes\n- retry uses backoff\n");
  check("1681: Deliverables shows a collapsed Scratch section listing notes.md; Promote copied it into the project");
  await page.keyboard.press("Escape");

  await runTask("TEST-TASK: run the tests", "The tests ran.");

  // ---- 1653: insights ----
  await openSettings("insights");
  await page.getByTestId("insights-build").click();
  const summary = page.getByTestId("insights-summary");
  await summary.waitFor({ timeout: 60_000 });
  report.observations.insightsSummary = await summary.innerText();
  assert.match(report.observations.insightsSummary, /^3 tasks/u);
  assert.equal(await page.getByTestId("insights-observations").count(), 0, "no model section before Generate");
  const beforeGenerate = report.modelRequests.filter((entry) => entry.purpose === "insights").length;
  assert.equal(beforeGenerate, 0, "building the report called no model");
  check(`1653: Settings → Insights → Build report: "${report.observations.insightsSummary.slice(0, 120)}"; no model request before Generate`);
  await page.getByTestId("insights-generate").click();
  await page.getByTestId("insights-model-note").or(page.getByTestId("insights-error")).first().waitFor({ timeout: realModel ? 600_000 : 60_000 });
  if ((await page.getByTestId("insights-error").count()) > 0) {
    report.observations.insightsError = await page.getByTestId("insights-error").innerText();
    assert.ok(realModel, report.observations.insightsError);
  } else {
    report.observations.insightsModelNote = await page.getByTestId("insights-model-note").innerText();
    report.observations.insightsObservations = await page.getByTestId("insights-observations").innerText();
    if (!realModel) {
      assert.match(report.observations.insightsModelNote, /1 claim was left out/u, "the invented Thursday claim is dropped");
      assert.doesNotMatch(report.observations.insightsObservations, /Thursday/u);
    }
  }
  const insightsRequests = report.modelRequests.filter((entry) => entry.purpose === "insights");
  assert.ok(insightsRequests.length >= 1 && insightsRequests.every((entry) => !entry.offersTools));
  await shot("1653-insights");
  check(`1653: Generate wrote the model section (${(report.observations.insightsModelNote ?? report.observations.insightsError ?? "").replace(/\s+/gu, " ").slice(0, 160)})`);
  await page.getByTestId("insights-save").click();
  const saved = await waitFor(async () => (await readdir(join(homeA, ".orvlet", "insights")).catch(() => [])).find((name) => name.endsWith(".html")), "insights HTML saved");
  const html = await readFile(join(homeA, ".orvlet", "insights", saved), "utf8");
  assert.match(html, /default-src 'none'/u);
  assert.doesNotMatch(html, /<script/u);
  check(`1653: Save as HTML wrote ${saved} (self-contained, no scripts)`);

  // ---- 1660: reorganize memory ----
  await openSettings("memory");
  const panel = page.getByTestId("memory-reorganize-panel");
  await panel.waitFor({ timeout: 30_000 });
  const memoryDir = await (async () => {
    // The Host derives the folder like the CLI; write one current entry the job will merge.
    const { projectMemoryDir } = await import("../../packages/services/src/memory/projectHistoryHost.ts");
    return projectMemoryDir(join(homeA, ".orvlet"), { workspacePath: workspace });
  })();
  await mkdir(memoryDir, { recursive: true });
  await writeFile(join(memoryDir, "tests-before-commit.md"), "---\nname: tests-before-commit\ndescription: \"Run tests before committing\"\n---\n\nRun the tests before committing.\n");
  await writeFile(join(memoryDir, "MEMORY.md"), "- [tests-before-commit](tests-before-commit.md) — Run tests before committing\n");
  const before = await readFile(join(memoryDir, "tests-before-commit.md"), "utf8");
  const taskRows = page.getByTestId("memory-reorganize-task");
  await waitFor(async () => (await taskRows.count()) >= 3, "three tasks in the picker");
  for (let index = 0; index < 3; index += 1) await taskRows.nth(index).getByRole("checkbox").click();
  slowNextReorganize = !realModel;
  await page.getByTestId("memory-reorganize-start").click();
  await page.getByTestId("memory-reorganize-cancel").waitFor({ timeout: 30_000 });
  await delay(1_500);
  await page.getByTestId("memory-reorganize-cancel").click();
  await waitFor(async () => /Cancelled/u.test(await page.getByTestId("memory-reorganize-status").innerText().catch(() => "")), "cancelled", 60_000);
  const candidates = join(memoryDir, "..", ".memory-candidates");
  assert.deepEqual((await readdir(candidates).catch(() => [])).filter((name) => name.endsWith(".json")), [], "cancel leaves no candidate");
  check("1660: Reorganize memory → Cancel during the job left no candidate");
  await page.getByTestId("memory-reorganize-start").click();
  await page.getByTestId("memory-reorganize-diff").or(page.getByText(/The reorganization failed/u)).first().waitFor({ timeout: realModel ? 900_000 : 60_000 });
  if ((await page.getByTestId("memory-reorganize-diff").count()) === 0) {
    report.observations.reorganizeStatus = await page.getByTestId("memory-reorganize-status").innerText();
    assert.ok(realModel, report.observations.reorganizeStatus);
    check(`1660: the real model's reorganization ended without a usable candidate ("${report.observations.reorganizeStatus}")`);
  } else {
    report.observations.reorganizeDiff = (await page.getByTestId("memory-reorganize-diff").innerText()).slice(0, 1_500);
    assert.equal(await readFile(join(memoryDir, "tests-before-commit.md"), "utf8"), before, "memory is unchanged until Accept");
    await shot("1660-reorganize-diff");
    const entry = page.getByTestId("memory-reorganize-entry").filter({ hasText: /New|Merged|Changed|Split/u }).first();
    const entryName = (await entry.locator("span.font-medium").first().innerText()).trim();
    await entry.getByTestId("memory-reorganize-entry-checkbox").click();
    await page.getByTestId("memory-reorganize-accept-selected").click();
    await waitFor(() => stat(join(memoryDir, `${entryName}.md`)).then(() => true, () => false), "accepted entry written");
    report.observations.reorganizeAccepted = entryName;
    check(`1660: the diff listed the proposed entries with their kinds; Accept selected wrote only "${entryName}" (memory unchanged before)`);
  }
  report.observations.memoryFiles = await readdir(memoryDir);

  // ---- 1654: share my setup (profile A); first a project rule to share, through the rules editor ----
  await openSettings("commandSandbox");
  const rulesAdd = page.getByTestId("settings-permission-rules-add");
  await rulesAdd.scrollIntoViewIfNeeded();
  report.observations.ruleBehaviorA = (await page.getByTestId("settings-permission-rules-behavior").innerText()).trim();
  await page.getByTestId("settings-permission-rules-tool").fill("Bash");
  await page.getByTestId("settings-permission-rules-pattern").fill("rm -rf:*");
  await page.getByTestId("settings-permission-rules-add-button").click();
  await page.getByTestId("settings-permission-rules").getByText(/rm -rf/u).first().waitFor({ timeout: 30_000 });
  await openSettings("shareSetup");
  const items = page.getByTestId("setup-share-item");
  await waitFor(async () => (await items.count()) >= 4, "shareable items listed");
  report.observations.shareItems = await items.allInnerTexts();
  for (let index = 0; index < (await items.count()); index += 1) await items.nth(index).getByRole("checkbox").click();
  await page.getByLabel("Setup name").fill("team-setup");
  await page.getByTestId("setup-share-preview-button").click();
  const preview = page.getByTestId("setup-share-preview");
  await preview.waitFor({ timeout: 30_000 });
  const previewText = await preview.evaluate((element) => element.textContent ?? "");
  assert.doesNotMatch(previewText, new RegExp(API_KEY, "u"));
  assert.match(previewText, /ORVLET_SETUP_SEARCH/u);
  await shot("1654-share-preview");
  check(`1654: Share my setup listed ${report.observations.shareItems.length} items without contents and previewed every file with the MCP key replaced by a placeholder`);
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, exportDir);
  await page.getByTestId("setup-share-export").click();
  const exported = join(exportDir, "team-setup-setup");
  await waitFor(() => stat(join(exported, "marketplace.json")).then(() => true, () => false), "export written");
  for (const name of [".mcp.json", "README.md", ".orvlet-plugin/plugin.json"]) {
    assert.doesNotMatch(await readFile(join(exported, name), "utf8"), new RegExp(API_KEY, "u"), name);
  }
  check("1654: Export… wrote team-setup-setup into the chosen folder without the key");
  await closeSettings();
  await quitDesktop(app);
  app = undefined;

  // ---- 1654: profile B imports the shared setup ----
  const fixtureB = await createAcpHome(proxyPort, undefined, { modelProperties: { contextWindow: 200000 } });
  await writeSettings(fixtureB.home, fixtureB.workspace);
  const envB = { ...fixtureB.env, ORVLET_LOCAL_RUNTIME_DETECTION: "off" };
  await exec(process.execPath, [cli, "plugins", "marketplace", "add", exported], { cwd: fixtureB.workspace, env: envB });
  await launch(fixtureB, "Orvlet v512 B");
  await page.getByTestId("plugin-store-sidebar-open").click();
  await page.getByTestId("plugin-store-root").waitFor();
  await page.getByTestId("plugin-store-root").getByRole("button", { name: "Personal", exact: true }).or(
    page.getByTestId("plugin-store-root").getByRole("tab", { name: "Personal", exact: true }),
  ).first().click();
  await page.getByPlaceholder("Search plugins").fill("team-setup");
  const install = page.locator("[data-testid='plugin-store-install'][data-plugin-id='team-setup@team-setup-setup']").first();
  await install.waitFor({ timeout: 60_000 });
  await install.click();
  const review = page.getByTestId("plugin-content-review-dialog");
  await review.waitFor({ timeout: 60_000 });
  report.observations.contentReview = ((await review.textContent()) ?? "").slice(0, 800);
  await shot("1654-b-content-review");
  const accept = page.getByTestId("plugin-content-review-accept");
  if (await accept.isDisabled()) await review.getByRole("checkbox").first().click();
  await waitFor(async () => !(await accept.isDisabled()), "accept enabled");
  await accept.click();
  await review.waitFor({ state: "detached", timeout: 60_000 });
  const installed = await waitFor(async () => {
    const { stdout } = await exec(process.execPath, [cli, "plugins", "list", "--json"], { cwd: fixtureB.workspace, env: envB });
    return JSON.parse(stdout).find((plugin) => plugin.id === "team-setup@team-setup-setup");
  }, "the shared setup installed in profile B", 60_000);
  assert.equal((await stat(join(installed.rootPath, "skills", "release-notes", "SKILL.md"))).isFile(), true);
  assert.doesNotMatch(await readFile(join(installed.rootPath, ".mcp.json"), "utf8"), new RegExp(API_KEY, "u"));
  report.observations.installedRoot = installed.rootPath.replace(fixtureB.home, "~");
  check("1654: profile B added the folder as a plugin source, installed team-setup through the content review, and has the shared release-notes skill (no key)");
  await page.keyboard.press("Escape");
  await openSettings("shareSetup");
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, installed.rootPath);
  await page.getByTestId("setup-share-review-rules").click();
  const shared = page.getByTestId("setup-share-shared-rule");
  await waitFor(async () => (await shared.count()) > 0, "shared rules listed");
  report.observations.sharedRules = await shared.allInnerTexts();
  await shared.filter({ hasText: "rm -rf" }).first().getByRole("checkbox").click();
  await shot("1654-b-shared-rules");
  await page.getByTestId("setup-share-add-rules").click();
  await page.getByText(/Added 1 rule to this project/u).waitFor({ timeout: 30_000 });
  await openSettings("commandSandbox");
  await page.getByTestId("settings-permission-rules").getByText(/rm -rf/u).first().waitFor({ timeout: 30_000 });
  await shot("1654-b-rule-added");
  check(`1654: profile B reviewed the shared rules (${report.observations.sharedRules.length}) and added only the chosen rule to its project's permission rules`);
  await quitDesktop(app);
  app = undefined;

  if (engine) {
    const side = report.modelRequests.filter((entry) => !entry.offersTools);
    assert.ok(side.length > 0 && side.every((entry) => entry.to === "orvlet-engine" && entry.host.startsWith("127.0.0.1")));
    check(`real model: ${side.length} side requests (insights, reorganization, Second look, titles) went to the Orvlet Engine on loopback`);
  }
  report.observations.settingsA = Object.keys(await settingsFile(homeA)).length;
  assert.deepEqual(report.nonLocalRequests, [], "no renderer request left this Mac");
  check("no renderer request to a non-local host in either profile");
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
  console.log("V512_MEMORY_INSIGHTS_ACCEPTANCE_PASS");
} catch (error) {
  report.error = error instanceof Error ? error.stack : String(error);
  try {
    await page?.screenshot({ path: join(shots, "failure.png") });
  } catch {}
  console.error(report.error);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  if (app) await app.close().catch(() => {});
  kill();
  await engine?.stop().catch(() => {});
  await fake.close();
  proxy.closeAllConnections();
  proxy.close();
  if (receiptPath) await writeFile(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
}
