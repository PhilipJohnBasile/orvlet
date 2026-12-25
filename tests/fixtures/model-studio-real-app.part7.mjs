// Model Studio whole-app acceptance, part 7 (row 2800): the Train page's token preview with the model's own tokenizer: how many
// tokens the loss covers, which samples the context limit cuts, and what changes with packing.
//
//   ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 lane.sh app <you> -- timeout 1800 pnpm exec tsx \
//     tests/fixtures/model-studio-real-app.part7.mjs --python <python with mlx-lm> --model <small MLX model> --out <empty folder>
import { assert, check, openStudio, finishStudio, report, until, wants, writeFile, join, out } from "./model-studio-session.mjs";

try {
  const { page, newJob, setForm } = await openStudio();
  if (wants("tokens")) {
    const long = " The clerk filed the notice, the court reviewed the notice, and the parties agreed to the schedule for the next hearing.".repeat(14);
    const rows = [
      ...Array.from({ length: 6 }, (_, i) => ({ messages: [{ role: "user", content: `Summarise case ${i}.` }, { role: "assistant", content: `Case ${i}.${long}` }] })),
      ...Array.from({ length: 6 }, (_, i) => ({ messages: [{ role: "user", content: `Define term ${i}.` }, { role: "assistant", content: `Term ${i} means a short defined phrase.` }] })),
    ];
    const file = join(out, "data", "token-preview.jsonl");
    await writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n"));
    await setForm({ file, name: "tok-preview", iterations: 10 });
    const panel = newJob.getByTestId("train-token-preview");
    await panel.scrollIntoViewIfNeeded();
    await panel.getByRole("button", { name: "Preview tokens", exact: true }).click();
    const summary = panel.getByTestId("token-preview-summary");
    await until(async () => (await summary.count()) > 0, "token preview shown", 180_000);
    const summaryText = await summary.innerText();
    const truncation = await panel.getByTestId("token-preview-truncation").innerText();
    const flagged = await panel.getByTestId("token-preview-flagged").locator("li").allInnerTexts();
    const trainedSpans = await panel.getByTestId("token-preview-view").first().locator('[data-trained="true"]').count();
    const untrainedSpans = await panel.getByTestId("token-preview-view").first().locator('[data-trained="false"]').count();
    await page.screenshot({ path: join(out, "token-preview.png") });
    assert.match(summaryText, /12 samples/u, summaryText);
    assert.match(truncation, /samples are cut at 64 tokens/u, truncation);
    assert.ok(flagged.length >= 1 && flagged.every((line) => /cut to 64/u.test(line)), `the long samples are flagged: ${flagged.join(" | ")}`);
    assert.ok(trainedSpans > 0 && untrainedSpans > 0, "the highlighted sample separates trained answer tokens from the masked prompt");
    report.notes.tokenPreview = { summary: summaryText, truncation, flagged, trainedSpans, untrainedSpans };
    check(`2800: the Train page's token preview with the model's own tokenizer reported "${summaryText.slice(0, 150)}"; ${truncation.slice(0, 160)}; ${flagged.length} samples flagged; a highlighted sample shows ${trainedSpans} trained and ${untrainedSpans} masked token spans`);
  }
  await finishStudio();
} catch (error) {
  await finishStudio(error);
}
