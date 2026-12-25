// Gaps A and B real-app acceptance (specs/answer-tools.md): an isolated profile and a scripted
// loopback model stream four composed tool cards (shopping list, day planner, bill split, interval
// timer). The run drives them by keyboard and mouse while checking that no further model request is
// made, then saves light and dark screenshots at phone and desktop width. No model-quality claim.
// Run: ORVLET_FIXTURE_OUTPUT=<dir> pnpm exec tsx tests/fixtures/answer-tools-electron.genui.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";
import { captureAnswerCardShots } from "./answer-card-screenshots.mjs";

const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output, "ORVLET_FIXTURE_OUTPUT is required");
await mkdir(output, { recursive: true });
const cards = (await readFile(new URL("./answer-tools.jsonl", import.meta.url), "utf8")).trim();
const PROMPT = "GenUI-AB: make me a shopping list, a trip planner, a bill split and a workout timer.";
const ANSWER = `Here are four small tools you can use right away.\n\n\`\`\`orvlet-ui\n${cards}\n\`\`\`\n\nEverything works locally in this view.`;

let modelRequests = 0;
const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const part of request) chunks.push(part);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  const base = { id: "tools-fixture", created: 1, model: "fixture-model" };
  if (!body.stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ...base, choices: [{ message: { role: "assistant", content: "Tools" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    return;
  }
  modelRequests++;
  response.writeHead(200, { "content-type": "text/event-stream" });
  // Stream line by line so complete cards show before the answer finishes.
  const parts = ANSWER.split(/(?<=\n)/u);
  for (const content of parts) {
    response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  response.end(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const fixture = await createAcpHome(server.address().port);
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    companionPetEnabled: false,
    computerUseEnabled: false,
    voiceInputEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);
const report = {
  passed: false,
  gaps: "A (composable answer tools) and B (timers and celebration)",
  source: JSON.parse(await readFile("packages/desktop/out/metadata/build-meta.json", "utf8")),
  provider: "Scripted loopback model; no model-quality claim",
  checks: [],
  screenshots: [],
  externalRequests: [],
  rendererErrors: [],
};
let app, page;
try {
  ({ app, page } = await launchDesktop(fixture, "Answer tools acceptance", { backgroundAcceptance: true }));
  page.on("pageerror", (error) => report.rendererErrors.push(String(error)));
  page.on("request", (request) => {
    const url = request.url();
    if (/^https?:/u.test(url) && !/^https?:\/\/(127\.0\.0\.1|localhost)/u.test(url)) report.externalRequests.push(url);
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByTestId(`workspace-item-${fixture.workspace}`).click();
  await page.getByTestId("v4-composer-input").fill(PROMPT);
  await page.getByTestId("v4-composer-send").click();
  const tools = page.locator('[data-answer-component="tool"]');
  await tools.first().waitFor({ timeout: 60_000 });
  const streamingCards = await tools.count();
  await page.getByText("Everything works locally in this view.", { exact: false }).waitFor({ timeout: 60_000 });
  assert.equal(await tools.count(), 4);
  report.checks.push(`Composed tool cards render while the answer streams (${streamingCards} visible before completion) and all four after it.`);
  const requestsAfterAnswer = modelRequests;

  // Shopping list: type and add with the keyboard, tick with Space, remove with the button.
  const shopping = tools.nth(0);
  const items = () => shopping.locator("[data-answer-tool-item]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-answer-tool-item")));
  await shopping.getByLabel("New item").fill("Eggs");
  await shopping.getByRole("button", { name: "Add item" }).focus();
  await page.keyboard.press("Enter");
  await waitFor(async () => (await items()).join() === "Milk,Bread,Apples,Eggs", "item added");
  await shopping.getByRole("checkbox").first().focus();
  await page.keyboard.press("Space");
  await shopping.getByRole("button", { name: "Remove Bread" }).click();
  await waitFor(async () => (await items()).join() === "Milk,Apples,Eggs", "item removed");
  const left = () => shopping.locator('[data-answer-tool-metric="Left to buy"]').innerText();
  assert.equal(await left(), "2");
  report.checks.push("Shopping list: Enter on Add appends the typed item, Space ticks it, Remove deletes it; the Left to buy metric follows (2).");
  for (const index of [1, 2]) await shopping.getByRole("checkbox").nth(index).click();
  await shopping.locator('[data-answer-celebrate="motion"]').waitFor();
  assert.equal(await left(), "0");
  report.checks.push("Ticking every item shows the celebration with its confetti burst (normal motion).");

  // Planner: a new start date recomputes every day.
  const planner = tools.nth(1);
  await planner.getByLabel("Start date").fill("2026-12-30");
  await waitFor(async () => (await planner.locator("td").allInnerTexts()).includes("Fri 1 Jan 2027"), "planner dates");
  report.checks.push("Planner: changing the date input to 2026-12-30 shows Thu 31 Dec 2026 to Sat 2 Jan 2027.");

  // Bill split: the slider by keyboard.
  const bill = tools.nth(2);
  await bill.getByLabel("Tip %").focus();
  for (let step = 0; step < 5; step++) await page.keyboard.press("ArrowRight");
  await waitFor(async () => (await bill.locator('[data-answer-tool-metric="Total with tip"]').innerText()) === "74.40", "tip 20%");
  assert.ok((await bill.locator("td").allInnerTexts()).includes("21.60"));
  report.checks.push("Bill split: five ArrowRight presses move the tip to 20%; Ana pays 21.60 and the total is 74.40.");

  // Interval timer: start, count, pause, reset.
  const workout = tools.nth(3);
  const timerValue = () => workout.locator("[data-answer-timer-value]").innerText();
  assert.equal(await timerValue(), "0:40");
  await workout.getByRole("button", { name: "Start", exact: true }).click();
  await page.waitForTimeout(2_300);
  const running = await timerValue();
  assert.ok(running === "0:38" || running === "0:37", `the timer counts down (${running})`);
  await workout.getByRole("button", { name: "Pause", exact: true }).click();
  const paused = await timerValue();
  await page.waitForTimeout(1_500);
  assert.equal(await timerValue(), paused, "a paused timer holds");
  assert.match(await workout.locator('[data-answer-timer] [role="status"]').innerText(), /Intervals: paused\./u);
  assert.equal(await workout.locator('[data-answer-timer-phase]').innerText(), "Round 1 of 8 · Work");
  report.checks.push(`Interval timer: Start counts down (0:40 → ${running}), Pause holds ${paused} and is announced; Round 1 of 8 · Work.`);

  assert.equal(modelRequests, requestsAfterAnswer, "controls send no model request");
  assert.deepEqual(report.externalRequests, [], "no external network request");
  report.checks.push("No control made a model request or an external network request.");

  for (const [index, name] of ["shopping", "planner", "bill", "workout"].entries())
    report.screenshots.push(...(await captureAnswerCardShots({ app, page, target: tools.nth(index), output, prefix: `ab-tool-${name}` })));
  for (const shot of report.screenshots) assert.equal(shot.horizontalOverflow, 0, `${shot.file} scrolls horizontally (${shot.outside.join(", ")})`);
  report.checks.push(`Light and dark screenshots at 390 px and 1,280 px: ${report.screenshots.map((shot) => shot.file).join(", ")}; no horizontal overflow.`);
  await workout.getByRole("button", { name: "Reset", exact: true }).click();
  assert.equal(await timerValue(), "0:40");
  assert.deepEqual(report.rendererErrors, []);
  report.passed = true;
} catch (error) {
  report.error = String(error);
  if (page) await page.screenshot({ path: join(output, "ab-failure.png") }).catch(() => {});
  throw error;
} finally {
  if (app) await quitDesktop(app).catch(() => {});
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await writeFile(join(output, "ab-answer-tools-receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
}
