import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output);
await mkdir(output, { recursive: true });
const source = await readFile(new URL("./interactive-answer-data.jsonl", import.meta.url), "utf8");
const lines = source.trim().split("\n");
let releaseAnswer;
const gate = new Promise((resolve) => {
  releaseAnswer = resolve;
});
let answerRequests = 0;
let sawNativeGuidance = false;
const promptSignals = [];
const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  const requestText = JSON.stringify(body);
  sawNativeGuidance ||=
    requestText.includes("orvlet-ui") && requestText.includes("Interactive answers");
  const requested = requestText.includes("Show an interactive dinner example");
  if (requested) promptSignals.push({
    streaming: Boolean(body.stream),
    nativeFormat: requestText.includes("orvlet-ui"),
    desktopContext: requestText.includes("Orvlet Desktop"),
    nativeGuidance: requestText.includes("Interactive answers"),
    sections: (body.messages ?? []).flatMap((message) => {
      const text = typeof message.content === "string" ? message.content :
        (message.content ?? []).map((part) => part.text ?? "").join("\n");
      return text.split("\n").filter((line) => /^#{1,3} /.test(line)).slice(0, 50);
    }),
  });
  if (requested && body.stream) answerRequests++;
  const base = { id: "interactive-fixture", created: 1, model: "fixture-model" };
  if (body.stream) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    const delta = (content) =>
      response.write(
        `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`,
      );
    if (requested) {
      delta(`Explore the dinner plan below.\n\n\`\`\`orvlet-ui\n${lines[0]}\n`);
      await gate;
      delta(
        `${lines.slice(1).join("\n")}\n\`\`\`\n\nThe example is complete. Values stay in this view.`,
      );
    } else delta("Ready.");
    response.end(
      `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    );
  } else {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        ...base,
        choices: [
          {
            message: { role: "assistant", content: "Interactive dinner example" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      }),
    );
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const fixture = await createAcpHome(server.address().port);
const settingsFile = join(fixture.home, ".orvlet/v2/setting.json");
await writeFile(
  settingsFile,
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    companionPetEnabled: false,
    computerUseEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [
      { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
    ],
    recentProjects: [fixture.workspace],
  }),
);
const report = {
  passed: false,
  source: JSON.parse(await readFile("packages/desktop/out/metadata/build-meta.json", "utf8")),
  checks: [],
  rendererErrors: [],
  provider: "Scripted loopback model; no model-quality claim",
  sawNativeGuidance: false,
  promptSignals,
};
let app, page;
const launch = async () => {
  ({ app, page } = await launchDesktop(fixture, "Interactive answers acceptance", {
    backgroundAcceptance: true,
  }));
  page.on("pageerror", (error) => report.rendererErrors.push(String(error)));
  await page.getByTestId(`workspace-item-${fixture.workspace}`).click();
};
try {
  await launch();
  await page
    .getByTestId("v4-composer-input")
    .fill(
      "Show an interactive dinner example with a calculator, comparison, table, quiz, steps, metrics and chart.",
    );
  await page.getByTestId("v4-composer-send").click();
  let bill = page.getByLabel("Bill total", { exact: true });
  await bill.waitFor({ timeout: 60_000 });
  assert.equal(await page.getByText("The example is complete.", { exact: false }).count(), 0);
  await bill.fill("240");
  assert.equal(await page.locator('[data-answer-output="Per person"]').textContent(), "$72.00");
  report.checks.push(
    "The real provider stream reaches a native calculator before the answer completes; input recalculates locally.",
  );
  releaseAnswer();
  await page.getByText("The example is complete.", { exact: false }).waitFor();
  await waitFor(
    async () => (await page.locator("[data-answer-component]").count()) === 7,
    "all seven components",
  );
  assert.equal(await bill.inputValue(), "240");
  assert.equal(await page.locator('[data-answer-output="Per person"]').textContent(), "$72.00");
  report.checks.push(
    "Appending and completing the streamed answer retains the user's entered values and shows all seven component types.",
  );
  const priorCalls = answerRequests;
  await page.getByRole("button", { name: "Walking", exact: true }).click();
  await page.getByText("Correct.", { exact: false }).waitFor();
  await page.getByRole("button", { name: "Score", exact: true }).click();
  assert.match(
    await page.locator('[data-answer-component="table"] tbody tr').first().innerText(),
    /Car/,
  );
  await page.getByRole("button", { name: "Reset values", exact: true }).click();
  assert.equal(await bill.inputValue(), "120");
  assert.equal(answerRequests, priorCalls);
  report.checks.push("Quiz, table sorting and reset work without another provider request.");
  await page.locator('[data-answer-component="calculator"]').scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "answer.png") });
  await page.setViewportSize({ width: 900, height: 900 });
  const bounded = await page
    .locator('[data-testid="interactive-answer"]')
    .evaluate((element) => element.scrollWidth <= element.clientWidth + 2);
  assert.equal(bounded, true);
  await page.screenshot({ path: join(output, "answer-narrow.png") });
  report.checks.push(
    "Native answer cards stay within their conversation container at a 900px viewport.",
  );
  await bill.fill("360");
  assert.equal(await page.locator('[data-answer-output="Per person"]').textContent(), "$108.00");
  // Persist through the actual Settings UI; account/provider configuration is untouched.
  await page.getByTestId("task-settings-button").click();
  await page.getByTestId("settings-section-nav-appearance").click();
  await page.getByRole("combobox", { name: "Interactive answers", exact: true }).click();
  await page.getByRole("option", { name: "Collapsed", exact: true }).click();
  await waitFor(
    async () =>
      JSON.parse(await readFile(settingsFile, "utf8")).appearancePreferences?.interactiveAnswers ===
      "collapsed",
    "preference persistence",
  );
  await quitDesktop(app);
  app = null;
  await launch();
  bill = page.getByLabel("Bill total", { exact: true });
  if (!(await page.getByRole("button", { name: "Open interactive answer", exact: true }).count())) {
    await page.getByText(/interactive dinner example/i).first().click();
  }
  await page.getByRole("button", { name: "Open interactive answer", exact: true }).waitFor();
  assert.equal(await page.locator('[data-answer-component="calculator"] input').count(), 0);
  await page.getByRole("button", { name: "Open interactive answer", exact: true }).click();
  await bill.waitFor();
  assert.equal(await bill.inputValue(), "120");
  report.checks.push(
    "Collapsed preference and original answer survive a full app restart; local trial values reset and explicit opening restores controls.",
  );
  report.sawNativeGuidance = sawNativeGuidance;
  assert.equal(sawNativeGuidance, true);
  assert.deepEqual(report.rendererErrors, []);
  report.passed = true;
} catch (error) {
  report.error = String(error);
  if (page) await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  throw error;
} finally {
  releaseAnswer();
  if (app) await quitDesktop(app).catch(() => {});
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
}
