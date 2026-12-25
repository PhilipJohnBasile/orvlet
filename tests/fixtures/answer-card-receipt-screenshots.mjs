// Screenshot pass for real-model answer-card qualification receipts (specs/answer-tools.md,
// "Qualification", idea E). It replays each case's scored assistant rows from a receipt written by
// interactive-answers-real-model.test.ts through a scripted loopback model in an isolated desktop
// profile, then saves light and dark screenshots of the drawn answer at phone (390 px) and desktop
// (1,280 px) width next to the receipt and adds a `screenshots` list to it. An AnswerCard call is
// stored in the receipt as its equivalent orvlet-ui line and replayed as that line; both draw the same
// InteractiveAnswerBlock. Screenshots are for a person to review; nothing here is scored.
// Run: ORVLET_RECEIPT=<receipt.json> [ORVLET_FIXTURE_OUTPUT=<dir>] pnpm exec tsx tests/fixtures/answer-card-receipt-screenshots.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop } from "./desktop-acceptance-helpers.mjs";
import { captureAnswerCardShots } from "./answer-card-screenshots.mjs";

const receiptPath = process.env.ORVLET_RECEIPT;
assert.ok(receiptPath, "ORVLET_RECEIPT is required");
const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
assert.ok(Array.isArray(receipt.cases), "a qualification receipt has cases");
const output = process.env.ORVLET_FIXTURE_OUTPUT ?? dirname(receiptPath);
await mkdir(output, { recursive: true });
const stem = basename(receiptPath).replace(/\.json$/u, "");
const cases = receipt.cases.filter((entry) => Array.isArray(entry.answer) && entry.answer.length > 0);

let served = 0;
const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const part of request) chunks.push(part);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  const base = { id: "receipt-replay", created: 1, model: "receipt-replay" };
  if (!body.stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ...base, choices: [{ message: { role: "assistant", content: "Replay" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    return;
  }
  // The last user message names the case to replay.
  const last = [...(body.messages ?? [])].reverse().find((message) => message.role === "user");
  const text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
  const entry = cases.find((candidate) => text.includes(`[replay ${candidate.id}]`));
  served++;
  const content = entry ? entry.answer.join("\n\n") : "No such case.";
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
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

const screenshots = [];
let app, page;
try {
  ({ app, page } = await launchDesktop(fixture, "Receipt screenshot pass", { backgroundAcceptance: true }));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByTestId(`workspace-item-${fixture.workspace}`).click();
  for (const entry of cases) {
    const before = await page.locator('[data-testid="interactive-answer"]').count();
    const requests = served;
    // The cases are replayed as consecutive turns of one task; each answer is its own assistant row.
    await page.getByTestId("v4-composer-input").fill(`[replay ${entry.id}] Screenshot pass for ${stem}.`);
    await page.getByTestId("v4-composer-send").click();
    const started = Date.now();
    while (served === requests && Date.now() - started < 60_000) await page.waitForTimeout(200);
    await page.waitForTimeout(2_000);
    const blocks = page.locator('[data-testid="interactive-answer"]');
    const drawn = (await blocks.count()) > before;
    const target = drawn ? blocks.last() : page.locator("main").first();
    const shots = await captureAnswerCardShots({ app, page, target, output, prefix: `${stem}-${entry.id}` });
    screenshots.push({ caseId: entry.id, passed: entry.passed, nativeBlockDrawn: drawn, shots });
  }
} finally {
  if (app) await quitDesktop(app).catch(() => {});
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
receipt.screenshots = { note: "Light and dark at phone (390 px, viewport emulation) and desktop (1,280 px) width; replayed from the scored rows; not scored.", cases: screenshots };
await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
console.log(JSON.stringify({ receipt: receiptPath, cases: screenshots.length, files: screenshots.flatMap((entry) => entry.shots.map((shot) => shot.file)) }));
