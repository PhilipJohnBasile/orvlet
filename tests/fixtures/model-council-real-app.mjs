// Model council (specs/model-council.md): in the real Electron app, a side-by-side comparison of
// two scripted loopback models gets a prompt, then the council runs with the first model as chair
// and the verdict panel shows the consensus and a score per model. The chair sees anonymized
// delegates; the scripted chair scores whichever delegate gave the "Alpha" answer 9, so the panel
// proves the scores were mapped back to the right models through the shuffled labels.
// Navigation note: in the current layout Compare models lives in Studio, not Settings
// (packages/ui/src/lib/settingsRedirects.ts: modelComparisons → "Studio: Evals / Compare"; the
// settings-section-nav-modelComparisons item no longer exists), so this fixture reaches the same
// Compare models page through Studio's compare flow, as studio-compare-real-app.s5.mjs does.
// Run: ORVLET_TEST_OUT_DIR=/tmp/model-council-fixture timeout 900 node --import tsx tests/fixtures/model-council-real-app.mjs
import { assert, runRealApp, waitFor } from "./trd-real-app-common.mjs";

const PROMPT = "Why is the sky blue? Answer briefly.";
const ALPHA = "Alpha delegate answer: air molecules scatter blue sunlight more than other colors (Rayleigh scattering).";
const BETA = "Beta delegate answer: the sky looks blue because sunlight is scattered by the air.";
const CONSENSUS = "Both delegates attribute the blue sky to scattering of sunlight by air.";

function userText(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const last = [...messages].reverse().find((message) => message.role === "user");
  return typeof last?.content === "string" ? last.content : "";
}

// Comparison and council requests offer no tools, so they arrive through respondWithoutTools.
// The chair's request is the one naming the council; delegate requests are the bare prompt.
function respondWithoutTools(body) {
  const content = userText(body);
  if (content.includes("chair of a model council")) {
    const sections = [...content.matchAll(/Delegate (\d+):\n([\s\S]*?)(?=\n\nDelegate \d+:|\n\nReply with)/gu)].map((match) => ({
      delegate: Number(match[1]),
      text: match[2],
    }));
    const scores = sections.map((section) =>
      section.text.includes("Alpha delegate answer")
        ? { delegate: section.delegate, score: 9, rationale: "Names the mechanism and is precise." }
        : { delegate: section.delegate, score: 7, rationale: "Right idea, less precise." },
    );
    return {
      text: [
        JSON.stringify({
          consensus: CONSENSUS,
          disagreements: ["Only one delegate names Rayleigh scattering."],
          scores,
          recommendation: "Use the answer that names Rayleigh scattering.",
        }),
      ],
    };
  }
  if (content.includes(PROMPT)) {
    return { text: [body.model === "second-fixture" ? BETA : ALPHA] };
  }
  return { text: ["Fixture title"] };
}

await runRealApp({
  name: "model-council",
  scope: "Source Electron app on a disposable profile: side-by-side comparison, then a council verdict read back from the panel",
  extraModelIds: ["second-fixture"],
  extraModelProperties: { "second-fixture": { contextWindow: 200_000, promptProfile: "full" } },
  script: [],
  modelOptions: { respondWithoutTools },
  async run({ page, check, shot }) {
    // Studio's compare flow opens Compare models with the two chosen models already checked
    // (the same steps as studio-compare-real-app.s5.mjs).
    await page.getByTestId("sidebar-view-menu").click();
    await page.getByTestId("sidebar-view-studio").click();
    await page.getByTestId("studio-home").waitFor({ timeout: 60_000 });
    await page.getByTestId("studio-outcome-compare").click();
    const flow = page.getByTestId("studio-flow-compare");
    await flow.waitFor({ timeout: 30_000 });
    const first = flow.getByRole("combobox", { name: "First model" });
    await waitFor(async () => (await first.locator("option").count()) >= 3, "both models listed", 60_000);
    const values = await first.locator("option").evaluateAll((nodes) => nodes.map((node) => node.value).filter(Boolean));
    assert.ok(values.length >= 2, `two models are offered: ${values.join(" | ")}`);
    await flow.getByRole("combobox", { name: "First model" }).selectOption(values[0]);
    await flow.getByRole("combobox", { name: "Second model" }).selectOption(values[1]);
    await flow.getByTestId("studio-compare-next").click();
    await flow.getByTestId("studio-compare-mode-side").click();
    await flow.getByTestId("studio-compare-continue").click();
    await flow.getByTestId("studio-compare-side").click();
    const form = page.locator("[data-model-comparison-new]");
    await form.waitFor({ timeout: 60_000 });
    await waitFor(async () => (await page.getByRole("checkbox", { checked: true }).count()) === 2, "exactly two models checked", 30_000);
    const create = page.locator("[data-model-comparison-create]");
    await waitFor(async () => !(await create.isDisabled()), "the comparison can be created", 30_000);
    await create.click();
    await check("Studio → Check or compare models created a side-by-side comparison of the two fixture models", { models: values });

    const composer = page.locator("[data-model-comparison-composer]");
    await composer.waitFor({ timeout: 30_000 });
    await composer.fill(PROMPT);
    await page.locator("[data-model-comparison-send]").click();
    await waitFor(
      async () => (await page.locator('[data-comparison-answer-status="done"]').count()) === 2,
      "both delegate answers to finish",
      120_000,
    );
    assert.match(await page.locator('[data-comparison-answer="fixture/fixture-model"]').innerText(), /Alpha delegate answer/u);
    assert.match(await page.locator('[data-comparison-answer="fixture/second-fixture"]').innerText(), /Beta delegate answer/u);
    await shot("01-answers");
    await check("Both models answered the same prompt side by side");

    const panel = page.locator("[data-comparison-council]");
    await panel.waitFor({ timeout: 30_000 });
    assert.equal(await panel.getAttribute("data-comparison-council-status"), "absent");
    const runButton = page.locator("[data-comparison-council-run]");
    await waitFor(async () => !(await runButton.isDisabled()), "Run council to be enabled with the default chair", 30_000);
    await runButton.click();
    await page.locator('[data-comparison-council-status="done"]').waitFor({ timeout: 120_000 });
    const panelText = await panel.innerText();
    assert.match(panelText, new RegExp(CONSENSUS.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
    assert.match(panelText, /Only one delegate names Rayleigh scattering\./u);
    assert.match(panelText, /Use the answer that names Rayleigh scattering\./u);
    const alphaScore = await page.locator('[data-comparison-council-score="fixture/fixture-model"]').innerText();
    const betaScore = await page.locator('[data-comparison-council-score="fixture/second-fixture"]').innerText();
    assert.match(alphaScore, /^9 \/ 10/u, `the Alpha model kept the chair's 9 through the shuffled labels: ${alphaScore}`);
    assert.match(betaScore, /^7 \/ 10/u, `the Beta model kept the chair's 7: ${betaScore}`);
    await shot("02-council-verdict");
    await check("The council verdict panel shows the consensus, disagreements, both scores and the recommendation", {
      alphaScore,
      betaScore,
    });
  },
});
