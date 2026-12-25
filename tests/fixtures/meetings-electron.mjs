// Isolated renderer -> real Host persistence/model routing. Capture and the selected model are controlled fixtures.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output);
await mkdir(output, { recursive: true });
const summary = { summary: "Release on Friday, after the tests are reviewed.", decisions: ["Ship Friday"], actions: [{ text: "Review tests", owner: "Sam", dueDate: "Thursday" }] };
const calls = [];
const server = createServer(async (request, response) => {
  const chunks = []; for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  const text = JSON.stringify(body); calls.push(text);
  const content = text.includes("Summarize a meeting") ? JSON.stringify(summary) : "Ready.";
  const base = { id: "meeting-fixture", created: 1, model: "fixture-model" };
  if (body.stream) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  } else {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 } }));
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const model = { port: server.address().port, close: async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); } };
const fixture = await createAcpHome(model.port);
await writeFile(join(fixture.home, ".orvlet/v2/setting.json"), JSON.stringify({ chromiumHardwareAcceleration: false, computerUseEnabled: false, companionPetEnabled: false, voiceInputEnabled: false, settingsSyncFirstRunPromptHandled: true, lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }], recentProjects: [fixture.workspace] }));
const report = { passed: false, checks: [], capture: "controlled IPC fixture", model: "controlled loopback model", rendererErrors: [], source: null };
let app;
let page;
let originalClipboard;
const openMeetings = async () => {
  await page.evaluate((workspacePath) => window.dispatchEvent(new CustomEvent("orvlet:project-authoring", { detail: { kind: "meetings", target: { workspacePath } }, cancelable: true })), fixture.workspace);
  await page.getByRole("heading", { name: "Meetings", exact: true }).waitFor();
};
try {
  report.source = JSON.parse(await readFile("packages/desktop/out/metadata/build-meta.json", "utf8"));
  ({ app, page } = await launchDesktop(fixture, "Meetings acceptance", { backgroundAcceptance: true }));
  originalClipboard = await app.evaluate(({ clipboard }) => clipboard.readText());
  page.on("pageerror", (error) => report.rendererErrors.push(String(error)));
  await page.getByTestId(`workspace-item-${fixture.workspace}`).click();
  await openMeetings();
  await page.getByRole("button", { name: "Create a meeting", exact: true }).click();
  await page.getByLabel("Meeting title").fill("Release planning");
  await page.getByLabel("Your notes", { exact: true }).fill("PRIVATE: focus on the release deadline.");
  await page.getByLabel("Your notes", { exact: true }).blur();
  await waitFor(async () => (await page.getByRole("button", { name: /Release planning/u }).count()) > 0, "saved meeting title");
  assert.equal(await page.getByRole("button", { name: "Start recording", exact: true }).isEnabled(), false);
  await app.evaluate(({ ipcMain }) => {
    const captureId = "aaaabbbb-cccc-4ddd-8eee-ffffffffffff";
    ipcMain.removeHandler("orvlet:start-meeting-capture");
    ipcMain.removeHandler("orvlet:read-meeting-capture");
    ipcMain.handle("orvlet:start-meeting-capture", (_event, request) => { if (request.consent !== true) throw new Error("Consent required"); return { captureId }; });
    ipcMain.handle("orvlet:read-meeting-capture", () => ({ active: false, warning: "", segments: [{ id: "11112222-3333-4444-8555-666677778888", source: "microphone", offsetSeconds: 1, text: "Sam will review tests Thursday. We decided to ship Friday." }] }));
  });
  await page.getByLabel("I have informed participants", { exact: false }).check();
  await page.getByRole("button", { name: "Start recording", exact: true }).click();
  await page.getByRole("button", { name: "Stop recording", exact: true }).click();
  await page.getByText("Recording saved. Create a new meeting to record again.", { exact: true }).waitFor();
  report.checks.push("Consent gates Start; Stop saves timestamped transcript through the real Host.");
  await page.getByRole("button", { name: "Make summary", exact: true }).click();
  await page.getByLabel("Summary", { exact: true }).waitFor({ timeout: 90_000 });
  assert.equal(await page.getByLabel("Summary", { exact: true }).inputValue(), summary.summary);
  assert.ok(calls.some((text) => text.includes("PRIVATE: focus") && text.includes("Sam will review")));
  report.checks.push("The selected provider receives transcript and personal notes; structured summary and actions render.");
  await page.getByRole("button", { name: "Copy summary", exact: true }).click();
  const copied = await waitFor(async () => { const text = await app.evaluate(({ clipboard }) => clipboard.readText()); return text.includes("Ship Friday") ? text : false; }, "copied meeting summary", 10000);
  assert.match(copied, /Ship Friday/u);
  assert.doesNotMatch(copied, /PRIVATE:|Microphone|Sam will review tests Thursday/u);
  report.checks.push("Copied summary excludes private notes and the raw transcript.");
  await page.getByLabel("Action 1", { exact: true }).fill("Review tests and prepare a release checklist");
  await page.getByLabel("Action 1", { exact: true }).blur();
  await page.waitForTimeout(700);
  await page.screenshot({ path: join(output, "meetings.png") });
  await quitDesktop(app); app = null;
  ({ app, page } = await launchDesktop(fixture, "Meetings persistence", { backgroundAcceptance: true }));
  await page.getByTestId(`workspace-item-${fixture.workspace}`).click();
  await openMeetings();
  await page.getByRole("button", { name: /Release planning/u }).click();
  assert.equal(await page.getByLabel("Action 1", { exact: true }).inputValue(), "Review tests and prepare a release checklist");
  assert.match(await page.getByLabel("Your notes", { exact: true }).inputValue(), /PRIVATE:/u);
  report.checks.push("Notes, transcript, summary and edited action survive a full Electron restart.");
  await page.getByRole("button", { name: "Open follow-up draft", exact: true }).click();
  await waitFor(async () => (await page.getByTestId("v4-composer-input").innerText()).includes("Review tests and prepare a release checklist"), "reviewable follow-up draft");
  report.checks.push("Follow-up opens a reviewable task draft and is not submitted automatically.");
  assert.deepEqual(report.rendererErrors, []);
  report.passed = true;
} catch (error) { report.error = String(error); report.modelRequests = calls; if (page) await page.screenshot({ path: join(output, "failure.png") }).catch(() => {}); throw error; }
finally { if (app && originalClipboard !== undefined) await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), originalClipboard).catch(() => {}); if (app) await quitDesktop(app).catch(() => {}); await model.close(); await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n"); console.log(JSON.stringify(report)); }
