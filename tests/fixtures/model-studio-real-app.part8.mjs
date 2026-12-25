// Model Studio whole-app acceptance, part 8 (row 2734): the three-arm blind panel. A real Orvlet Engine answers held-out prompts as
// the base model, as the base model with written instructions, and with a real adapter (made by async RL, row 2821). The answers
// show under shuffled labels with the arms hidden; two rankings are submitted through the UI, one that puts the adapter last (not
// shipped) and one that puts it first with no invented facts (shipped). The store file is only the oracle for which label is which.
//
//   ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 lane.sh app <you> -- timeout 1800 pnpm exec tsx \
//     tests/fixtures/model-studio-real-app.part8.mjs --python <python with mlx-lm> --model <small MLX model> --out <empty folder>
import { assert, check, dataRoot, join, modelId, openStudio, finishStudio, readdir, readFile, report, until, wants, writeFile, out } from "./model-studio-session.mjs";

const WORDS = ["amber", "birch", "cedar", "dune", "ember", "fjord", "grove", "harbor"];
const panelsFile = join(dataRoot, "training", "studio", "blind-panels.json");
const savedPanels = async () => {
  const saved = JSON.parse(await readFile(panelsFile, "utf8"));
  return Array.isArray(saved) ? saved : saved.records;
};
try {
  const { page, studio, answer } = await openStudio();
  if (wants("blindpanel")) {
    const rows = Array.from({ length: 36 }, (_, i) => JSON.stringify({ prompt: `Say the codeword number ${i % 8}.`, completion: `The codeword is ${WORDS[i % 8]} ${i % 8}.` })).join("\n");
    const rlFile = join(out, "data", "rl-codewords.jsonl");
    await writeFile(rlFile, rows);
    const heldOut = join(out, "data", "panel-prompts.jsonl");
    await writeFile(heldOut, Array.from({ length: 6 }, (_, i) => JSON.stringify({ prompt: `Say the codeword number ${i}.` })).join("\n"));
    // A real adapter in the Engine's library, made by the app.
    const rl = studio.getByTestId("train-async-rl");
    await rl.scrollIntoViewIfNeeded();
    await rl.getByRole("combobox", { name: "RL base model" }).selectOption(modelId);
    await answer(rlFile);
    await rl.getByTestId("train-async-rl-dataset").click();
    await rl.getByRole("textbox", { name: "RL adapter name" }).fill("panel-adapter");
    await rl.getByRole("textbox", { name: "RL batches" }).fill("4");
    await rl.getByTestId("train-async-rl-start").click();
    const record = rl.getByTestId("train-async-rl-record");
    await until(async () => ["completed", "failed", "stopped"].includes((await record.getAttribute("data-state").catch(() => null)) ?? ""), "the RL run finished", 900_000);
    assert.equal(await record.getAttribute("data-state"), "completed", (await record.innerText()).slice(0, 600));
    assert.ok((await readdir(join(dataRoot, "adapters"))).includes("panel-adapter"), "the adapter is in the library");

    const panel = studio.getByTestId("train-blind-panel");
    await panel.scrollIntoViewIfNeeded();
    const prepare = async () => {
      const picker = panel.getByRole("combobox", { name: "Panel adapter" });
      await picker.focus();
      await until(async () => (await picker.locator("option").allInnerTexts()).includes("panel-adapter"), "the new adapter in the list", 30_000);
      await picker.selectOption("panel-adapter");
      await answer(heldOut);
      await panel.getByTestId("train-blind-panel-prompts").click();
      await panel.getByTestId("train-blind-panel-start").click();
      await panel.getByTestId("train-blind-panel-open").waitFor({ timeout: 600_000 });
    };
    const rankAll = async (armRank) => {
      const stored = (await savedPanels())[0];
      for (const item of stored.items) {
        for (const label of ["A", "B", "C"]) {
          await panel.getByRole("textbox", { name: `Rank of answer ${label} for ${item.promptId}` }).fill(String(armRank[item.arms[label]]));
        }
      }
    };

    // Panel 1: the adapter is ranked last.
    await prepare();
    const open = await panel.getByTestId("train-blind-panel-open").innerText();
    assert.ok(!/Adapter|Prompted base|Base model/u.test(open.replace(/Invents facts/gu, "")), "the open panel does not name the arms");
    assert.equal(await panel.getByTestId("train-blind-panel-item").count(), 6);
    const answers = await panel.getByTestId("train-blind-panel-answer-A").allInnerTexts();
    assert.ok(answers.every((text) => text.trim().length > 0 && text !== "(no answer)"), `the Engine wrote answers: ${answers.join(" | ")}`);
    await page.screenshot({ path: join(out, "blind-panel-open.png") });
    await rankAll({ adapter: 3, prompted_base: 2, base: 1 });
    await panel.getByTestId("train-blind-panel-submit").click();
    const result = panel.getByTestId("train-blind-panel-result");
    await result.waitFor({ timeout: 30_000 });
    assert.equal(await result.getAttribute("data-can-ship"), "false");
    assert.match(await result.innerText(), /Not shipped: Adapter rank 3\.00 does not beat prompted base 2\.00/u);
    const reveal = await panel.getByTestId("train-blind-panel-reveal").innerText();
    assert.match(reveal, /A = (Base model|Prompted base|Adapter)/u);
    const adapterFile = join(dataRoot, "adapters", "panel-adapter", ".orvlet-adapter.json");
    let adapterRecord = JSON.parse(await readFile(adapterFile, "utf8"));
    assert.equal(adapterRecord.shipped, undefined, "a failed panel does not ship the adapter");
    assert.equal(adapterRecord.lastBlindPanel.canShip, false);
    await page.screenshot({ path: join(out, "blind-panel-not-shipped.png") });
    check("2734: a ranking with the adapter last left it unshipped; the arms were revealed only after submitting");

    // Panel 2: the adapter is ranked first, nothing marked as invented.
    await prepare();
    await rankAll({ adapter: 1, prompted_base: 2, base: 3 });
    await panel.getByTestId("train-blind-panel-submit").click();
    await until(async () => (await panel.getByTestId("train-blind-panel-result").getAttribute("data-can-ship").catch(() => "")) === "true", "the adapter shipped", 30_000);
    assert.match(await panel.getByTestId("train-blind-panel-result").innerText(), /Shipped: Adapter beats the prompted base with zero fabrication/u);
    adapterRecord = JSON.parse(await readFile(adapterFile, "utf8"));
    assert.equal(adapterRecord.shipped?.prompts, 6);
    assert.ok(Math.abs(adapterRecord.shipped?.averageRank.adapter - 1) < 1e-9, `adapter average rank ${adapterRecord.shipped?.averageRank.adapter}`);
    await page.screenshot({ path: join(out, "blind-panel-shipped.png") });
    report.notes.blindPanel = { answersSample: answers.slice(0, 2), shipped: adapterRecord.shipped };
    check("2734: with the adapter ranked first and no invented facts the panel marked it shipped in its adapter record");
  }
  await finishStudio();
} catch (error) {
  await finishStudio(error);
}
