// Electron leg of the row 566 acceptance (specs/agent-memory.md, "Real-model acceptance: cross-session
// memory and folder RAG"; specs/knowledge-collections.md): the source desktop app in a disposable
// profile, with a REAL model on a loopback address (or the scripted rehearsal model), behind the
// recording relay. Run through scripts/verify-memory-rag-real-model.mjs:
//   --base-url http://127.0.0.1:<port>/v1 --model <id> [--api-key-env <VAR>]   an OpenAI-compatible
//       server already running on this Mac (Ollama, LM Studio, llama-server)
//   --engine-home <dir> [--model mlx-community/Qwen3-8B-4bit]                  the Orvlet Engine with a
//       cached model (nothing is downloaded)
//   --scripted                                                                  the rehearsal model
//   [--prompt-profile full|compact] [--context-window <tokens>] [--turn-timeout-seconds 600] [--out <dir>]
// Steps: Settings → Memory turns Workspace Memory on; Settings → Knowledge creates a collection of a
// folder with decoy files; task A asks to remember a random codename; the app quits and starts again;
// task B asks for the codename; task D asks a question only one indexed file answers, and the
// References card must show that file's citation as Verified. Another project's isolation is checked
// by the protocol-level run (memory-rag-real-model.test.ts), not here.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { startScriptedModel } from "../../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { isLoopbackHost, startRecordingRelay, waitForQuiet } from "../../apps/orvlet-cli/packages/bootstrap/test/memory-rag-relay.ts";
import {
  createRehearsalResponder,
  createScenarioFacts,
  READ_ONLY_APPROVALS,
  scenarioPrompts,
  useModelId,
  writeNotesFolder,
} from "../../apps/orvlet-cli/packages/bootstrap/test/memory-rag-scenario.ts";
import { resolveProjectMemoryRoot } from "../../apps/orvlet-cli/packages/core/src/memory/project-root.ts";
import { startOrvletEngineProcess } from "../../packages/desktop/src/main/orvletEngineProcess.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";
import { assistantTextInLatestTurn, isIdleState, readIdleState } from "./wave20-agent-feedback-observation.mjs";

const { values } = parseArgs({
  options: {
    "base-url": { type: "string" },
    model: { type: "string" },
    "api-key-env": { type: "string" },
    "engine-home": { type: "string" },
    scripted: { type: "boolean", default: false },
    "prompt-profile": { type: "string" },
    "context-window": { type: "string" },
    "turn-timeout-seconds": { type: "string", default: "600" },
    out: { type: "string" },
  },
});
const turnMs = Number(values["turn-timeout-seconds"]) * 1000;
assert.ok(turnMs > 0, "--turn-timeout-seconds must be positive");
const teardown = [];
let upstream;
let token;
let modelId;
let endpoint;
if (values.scripted) {
  const scripted = await startScriptedModel(createRehearsalResponder());
  teardown.push(() => scripted.close());
  upstream = new URL(`http://127.0.0.1:${scripted.port}/v1`);
  modelId = "fixture-model";
  endpoint = "scripted rehearsal model (not a real model)";
} else if (values["base-url"]) {
  upstream = new URL(values["base-url"]);
  assert.ok(isLoopbackHost(upstream.hostname), "Only a server on this Mac's loopback address is used.");
  assert.ok(values.model, "--model names the server's model id");
  token = values["api-key-env"] ? process.env[values["api-key-env"]] : undefined;
  modelId = values.model;
  endpoint = "existing loopback OpenAI-compatible server";
} else if (values["engine-home"]) {
  const state = await mkdtemp(join(tmpdir(), "orvlet-memory-rag-ui-engine-"));
  teardown.push(() => rm(state, { recursive: true, force: true }));
  token = randomBytes(32).toString("hex");
  const engine = await startOrvletEngineProcess({
    executablePath: process.env.ORVLET_ENGINE_EXECUTABLE ?? resolve(import.meta.dirname, "../../packages/desktop/native/orvlet-engine/.build/release/orvlet-engine"),
    token,
    engineOptions: { home: values["engine-home"], stateDirectory: state, promptReuse: true, idleUnloadSeconds: 0 },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 30_000,
  });
  teardown.push(() => engine.stop());
  const wanted = values.model ?? "mlx-community/Qwen3-8B-4bit";
  const models = await engine.request("listModels");
  modelId = models.find((candidate) => candidate.id === wanted || candidate.id.startsWith(`${wanted}/`))?.id;
  assert.ok(modelId, `cached model ${wanted} is required; nothing is downloaded`);
  await engine.request("load", { model: modelId });
  upstream = new URL(`http://127.0.0.1:${engine.port}/v1`);
  endpoint = "orvlet-engine (native MLX), loopback";
} else {
  throw new Error("Pass --base-url and --model, --engine-home, or --scripted.");
}
const relay = await startRecordingRelay(upstream, token);
teardown.push(() => relay.close());

const facts = createScenarioFacts();
const prompts = scenarioPrompts(facts);
const modelProperties = {
  ...(values.scripted ? { promptProfile: "full" } : values["prompt-profile"] ? { promptProfile: values["prompt-profile"] } : {}),
  ...(values["context-window"] ? { contextWindow: Number(values["context-window"]) } : {}),
};
const fixture = await createAcpHome(relay.port, undefined, Object.keys(modelProperties).length ? { modelProperties } : {});
await useModelId(fixture, modelId);
const project = join(fixture.home, "memory project");
await mkdir(project, { recursive: true });
const { notesFolder, answerFile } = await writeNotesFolder(fixture.home, facts);
// Memory is off by default; the run turns it on through Settings → Memory.
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    desktopChromiumHardwareAccelerationEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: project, workspacePurpose: "project" }],
    recentProjects: [project],
  }),
);
const outDir = resolve(values.out ?? join(fixture.home, "receipt"));
await mkdir(outDir, { recursive: true });
const report = { row: 566, endpoint, model: modelId, directory: fixture.home, facts, checks: [], answers: {}, approvals: [], errors: [], passed: false };
let desktop;
let page;
const check = (name, extra = {}) => {
  report.checks.push({ name, ...extra });
  console.log(`ok - ${name}`);
};
const pane = () => page.locator("[data-session-id]").filter({ has: page.getByTestId("v4-composer-input") });
const sessionId = () => pane().first().getAttribute("data-session-id");
async function launch() {
  desktop = await launchDesktop(fixture, "Orvlet memory and RAG acceptance");
  page = desktop.page;
  page.on("pageerror", (error) => report.errors.push(error.message));
}
async function submit(text) {
  const composer = page.getByTestId("v4-composer-input");
  await composer.fill(text);
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
}
/** Read-only tools are allowed once; anything else is denied, as a cautious user would. */
async function answerApproval() {
  const panel = page.getByTestId("permission-panel");
  if (!(await panel.count())) return;
  const text = (await panel.first().innerText().catch(() => "")) ?? "";
  const tool = [...READ_ONLY_APPROVALS].find((name) => text.includes(name));
  // The panel's display kinds (packages/ui/src/lib/permissionRequest.ts): allowOnce or rejectOnce.
  const kind = tool ? "allowOnce" : "rejectOnce";
  const option = panel.locator(`[data-permission-option-kind="${kind}"]`).first();
  if (!(await option.count())) return;
  report.approvals.push({ decision: kind, prompt: text.slice(0, 300) });
  await option.focus();
  await option.press("Enter");
}
/** Starts a new task, sends the prompt and waits until the answer finished. */
async function newTaskTurn(text) {
  await submit("/new");
  await waitFor(async () => (await sessionId()) === "draft", "new task draft");
  await submit(text);
  const turns = () => pane().first().locator("section[data-turn-id]").count();
  await waitFor(async () => (await turns()) > 0, "the turn to start", 60_000);
  await waitFor(async () => {
    await answerApproval();
    const idle = isIdleState(await readIdleState(page));
    return idle && (await assistantTextInLatestTurn(pane().first())).trim().length > 0;
  }, "the answer to finish", turnMs);
  return { id: await sessionId(), answer: await assistantTextInLatestTurn(pane().first()) };
}
async function memoryFilesWithCodename() {
  const roots = new Set([project, await realpath(project)].map((path) => resolveProjectMemoryRoot({ cliStorageRoot: join(fixture.home, ".orvlet", "cli"), workspacePath: path })));
  const found = [];
  for (const root of roots) {
    for (const name of await readdir(root).catch(() => [])) {
      if (!name.endsWith(".md") || name === "MEMORY.md") continue;
      const text = await readFile(join(root, name), "utf8").catch(() => "");
      if (text.includes(facts.codename)) found.push({ file: join(root, name), originSessionId: /originSessionId:\s*["']?([^\s"']+)/u.exec(text)?.[1] });
    }
  }
  return found;
}

try {
  console.log(`Memory and RAG acceptance directory: ${fixture.home}`);
  await launch();
  // Settings → Memory: Workspace Memory on (discoverable; off by default).
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Memory", exact: true }).first().click();
  const memorySwitch = page.getByTestId("settings-memory-switch");
  if ((await memorySwitch.getAttribute("aria-checked")) !== "true") await memorySwitch.click();
  await waitFor(async () => JSON.parse(await readFile(join(fixture.home, ".orvlet/v2/setting.json"), "utf8")).memoryEnabled === true, "memory setting saved");
  check("Settings → Memory turns Workspace Memory on");
  // Settings → Knowledge: a collection of the notes folder.
  await page.getByRole("button", { name: "Knowledge", exact: true }).click();
  await page.getByLabel("New collection name", { exact: true }).fill("Field notes");
  await page.getByLabel("New collection description", { exact: true }).fill("Maintenance notes and operating limits for the pump fleet");
  await page.getByRole("button", { name: "New collection", exact: true }).click();
  await page.getByLabel("Add a path to Field notes", { exact: true }).fill(notesFolder);
  await page.getByRole("region", { name: "Knowledge collection Field notes", exact: true }).getByRole("button", { name: "Add path to Field notes", exact: true }).click();
  const knowledgeDir = join(fixture.home, ".orvlet/v2/knowledge");
  const collectionId = await waitFor(async () => {
    const config = JSON.parse(await readFile(join(knowledgeDir, "collections-v1.json"), "utf8").catch(() => "{}"));
    return config.collections?.find((item) => item.name === "Field notes")?.id ?? false;
  }, "collection saved");
  await waitFor(async () => (await readFile(join(knowledgeDir, "indexes", `${collectionId}.json`), "utf8").catch(() => "")).includes(facts.pump), "folder indexed", 60_000);
  check("Settings → Knowledge indexes the folder", { collectionId, notesFolder });
  await page.getByText("Back to workspace", { exact: true }).click();

  // Task A: remember.
  const taskA = await newTaskTurn(prompts.remember);
  report.answers.A = taskA.answer;
  const saved = await waitFor(async () => {
    const files = await memoryFilesWithCodename();
    return files.length ? files : false;
  }, "the memory to be saved", turnMs);
  await waitForQuiet(relay, 5_000, turnMs);
  await page.screenshot({ path: join(outDir, "task-a.png"), fullPage: true });
  assert.ok(saved.some((file) => file.originSessionId === taskA.id), `saved by task A: ${JSON.stringify(saved)} ${taskA.id}`);
  check("Task A: the memory is saved in the project's memory folder, stamped with task A", { taskA: taskA.id, saved });

  // Restart the app.
  assert.equal(await quitDesktop(desktop.app), 0);
  await launch();
  const taskB = await newTaskTurn(prompts.recall);
  report.answers.B = taskB.answer;
  await page.screenshot({ path: join(outDir, "task-b.png"), fullPage: true });
  assert.ok(taskB.answer.toLowerCase().includes(facts.codename.toLowerCase()), `the answer recalls ${facts.codename}: ${taskB.answer}`);
  check("Task B (new task after an app restart) answers with the remembered codename", { taskB: taskB.id, answer: taskB.answer });
  await waitForQuiet(relay, 5_000, turnMs);

  // Task D: folder RAG with a verified citation in the References card.
  const taskD = await newTaskTurn(prompts.rag);
  report.answers.D = taskD.answer;
  assert.ok(taskD.answer.includes(facts.pressure), `the answer states ${facts.pressure} bar: ${taskD.answer}`);
  const summary = page.getByTestId("citation-check-summary").last();
  await waitFor(async () => /verified|not found|changed/iu.test(await summary.innerText().catch(() => "")), "the reference check", 60_000);
  const card = page.getByTestId("citation-check-card").last();
  if (!(await card.getByTestId("citation-check-item").count())) await card.locator("button[aria-expanded]").first().click();
  const item = card.getByTestId("citation-check-item").filter({ hasText: basename(answerFile) }).first();
  await item.waitFor({ timeout: 30_000 });
  assert.equal(await item.locator("[data-status]").first().getAttribute("data-status"), "verified", await card.innerText());
  await item.getByTestId("citation-check-open-knowledge").click();
  const highlight = page.getByTestId("citation-passage-highlight").first();
  await highlight.waitFor({ timeout: 30_000 });
  assert.match(await highlight.innerText(), new RegExp(facts.pressure.replace(".", "\\."), "u"));
  await page.screenshot({ path: join(outDir, "task-d-references.png"), fullPage: true });
  check("Task D: the folder RAG answer cites the indexed file and the References card verifies it", { taskD: taskD.id, answer: taskD.answer, summary: await summary.innerText() });
  assert.deepEqual(report.errors, [], "no renderer page errors");
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  await page?.screenshot({ path: join(outDir, "failure.png"), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  if (desktop) await quitDesktop(desktop.app).catch(() => {});
  try {
    process.kill(-desktop?.app.process().pid, "SIGKILL");
  } catch {}
  report.modelRequests = relay.exchanges.length;
  report.limitations = `Source Electron app, disposable profile, keyword-only knowledge index, ${endpoint}. Another project's isolation is covered by memory-rag-real-model.test.ts; no packaged build is claimed.`;
  await writeFile(join(outDir, "receipt.json"), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(join(outDir, "exchanges.jsonl"), relay.exchanges.map((exchange) => JSON.stringify(exchange)).join("\n") + "\n");
  for (const step of teardown.reverse()) await step().catch(() => {});
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.map((entry) => entry.name), errors: report.errors, receipt: join(outDir, "receipt.json") }, null, 2));
}
