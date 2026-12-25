// Model Studio whole-app acceptance, part 6 (row 2742): verifier-gated rejection-sampling data. The real Engine and the real
// small model write several answers per brief, the gate keeps or drops them, and the resulting train.jsonl is accepted by New fine-tune.
//
//   ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 lane.sh app <you> -- timeout 1800 pnpm exec tsx \
//     tests/fixtures/model-studio-real-app.part6.mjs --python <python with mlx-lm> --model <small MLX model> --out <empty folder>
import { assert, check, dataRoot, join, modelId, openStudio, finishStudio, readFile, report, until, wants, writeFile, out } from "./model-studio-session.mjs";

const WORDS = ["amber", "birch", "cedar", "dune", "ember", "fjord", "grove", "harbor"];
try {
  const { page, studio, answer, newJob } = await openStudio();
  if (wants("verified")) {
    const briefs = join(out, "data", "vd-briefs.jsonl");
    await writeFile(briefs, WORDS.map((word, i) => JSON.stringify({ brief: `Say the codeword number ${i}.`, reference: `The codeword is ${word} ${i}.` })).join("\n"));
    const facts = join(out, "data", "vd-facts.jsonl");
    await writeFile(facts, WORDS.slice(0, 4).map((word) => JSON.stringify({ question: `Which codeword does the record give for ${word}?`, gold: `The record gives the codeword ${word}.` })).join("\n"));
    const panel = studio.getByTestId("train-verified-data");
    await panel.scrollIntoViewIfNeeded();
    await panel.getByRole("combobox", { name: "Verified data model" }).selectOption(modelId);
    await answer(briefs);
    await panel.getByTestId("train-verified-briefs").click();
    await answer(facts);
    await panel.getByTestId("train-verified-grounding").click();
    await panel.getByRole("textbox", { name: "Verified data name" }).fill("vd-codewords");
    await panel.getByRole("textbox", { name: "Gate must match" }).fill("codeword");
    await panel.getByTestId("train-verified-start").click();
    const record = panel.getByTestId("train-verified-record");
    await until(async () => (await record.count()) > 0, "build finished", 300_000);
    const saved = JSON.parse(await readFile(join(dataRoot, "training", "studio", "verified-data.json"), "utf8")).records[0];
    assert.equal(saved.briefs, 8);
    assert.equal(saved.candidates, 32, "every brief was sampled four times");
    assert.ok(saved.passing >= 1 && saved.passing <= saved.candidates, "the gate counted passing answers");
    assert.equal(saved.kept + saved.dropped.length, 8, "every brief was kept or dropped with a reason");
    assert.ok(saved.kept >= 1, `at least one brief had a passing answer (${saved.kept})`);
    assert.equal(saved.groundingPairs, 4);
    const files = await Promise.all(["train", "sft", "grounding"].map(async (n) => (await readFile(join(saved.directory, `${n}.jsonl`), "utf8")).trim().split("\n").length));
    assert.equal(files[0], saved.kept + saved.groundingPairs);
    const sft = (await readFile(join(saved.directory, "sft.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(sft.every((row) => /codeword/iu.test(row.messages[1].content)), "every kept answer passes the gate");
    await page.screenshot({ path: join(out, "verified-data.png") });
    await answer(join(saved.directory, "train.jsonl"));
    await newJob.getByTestId("train-base-model").click({ timeout: 120_000 });
    await page.getByRole("option", { name: new RegExp(modelId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u") }).click();
    await newJob.getByTestId("train-choose-dataset").click();
    const validation = newJob.getByTestId("train-dataset-validation");
    await until(async () => (await validation.getAttribute("data-ok").catch(() => null)) === "true", "train.jsonl validated by New fine-tune", 60_000);
    report.notes.verified = { kept: saved.kept, dropped: saved.dropped, candidates: saved.candidates, passing: saved.passing, grounding: saved.groundingPairs };
    check(`2742: ${modelId} wrote ${saved.candidates} answers for ${saved.briefs} briefs; the gate passed ${saved.passing}, kept the best for ${saved.kept} briefs and dropped ${saved.dropped.length} with a reason; ${saved.groundingPairs} grounding pairs were mixed in and New fine-tune accepted train.jsonl (${files[0]} rows)`);
  }
  await finishStudio();
} catch (error) {
  await finishStudio(error);
}
