// Model Studio whole-app acceptance, v830: One-click Optimize. The built desktop app builds quantized variants of a real
// bf16 MLX model through the Engine, scores the original and each variant on the same HellaSwag rows with the real worker, times
// greedy decoding, and keeps the fastest variant that matches the original's score.
//
//   ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 lane.sh app <you> -- timeout 3000 pnpm exec tsx \
//     tests/fixtures/model-studio-real-app.optimize-v830.mjs --python <python with mlx-lm> --model <bf16 MLX model> --rows <hellaswag jsonl> --out <empty folder>
import { assert, check, openStudio, finishStudio, report, until, wants, readFile, readdir, join, out, modelsDirectory, dataRoot, benchmarkRows, session } from "./model-studio-session.mjs";

try {
  const { page, studio, answer } = await openStudio();
  if (wants("optimize")) {
    assert.ok(benchmarkRows, "--rows (HellaSwag rows JSONL) is required");
    const card = studio.getByTestId("train-optimize");
    await card.scrollIntoViewIfNeeded();
    await until(async () => (await card.getByLabel("Model to optimize", { exact: true }).locator("option").allInnerTexts()).some((text) => text.includes("Qwen3")), "the Library model is listed", 180_000);
    await answer(benchmarkRows);
    await card.getByTestId("train-optimize-choose").click();
    await until(async () => (await card.getByTestId("train-optimize-choose").innerText()).includes(benchmarkRows.split("/").at(-1)), "rows file chosen", 20_000);
    await card.getByLabel("Optimize rows", { exact: true }).fill("40");
    await card.getByLabel("Optimized model name prefix", { exact: true }).fill("opt");
    for (const id of ["Try 6-bit", "Try oQ3.5"]) assert.equal(await card.getByLabel(id).isChecked(), false);
    await card.getByLabel("Try oQ4", { exact: true }).uncheck();
    const before = (await readdir(modelsDirectory)).sort();
    await card.getByTestId("train-optimize-run").click();
    const result = card.getByTestId("train-optimize-result");
    await until(async () => (await result.count()) > 0 || (await card.getByRole("alert").count()) > 0, "optimize finished", 40 * 60_000);
    if ((await result.count()) === 0) throw new Error(`Optimize failed: ${await card.getByRole("alert").innerText()}`);
    const summary = await card.getByTestId("train-optimize-summary").innerText();
    const rowsText = await card.getByTestId("train-optimize-row").evaluateAll((nodes) => nodes.map((node) => ({ variant: node.dataset.variant, verdict: node.dataset.verdict, text: node.textContent })));
    const winner = await result.getAttribute("data-winner");
    await page.screenshot({ path: join(out, "optimize.png") });
    const saved = JSON.parse(await readFile(join(dataRoot, "training", "optimize", "runs.json"), "utf8")).records[0];
    const after = (await readdir(modelsDirectory)).sort();
    assert.equal(saved.winner, winner);
    const original = saved.measures.find((item) => item.variant === "original");
    assert.ok(original.correct > 0 && original.tokensPerSecond > 0, "the original was scored and timed");
    assert.equal(saved.measures.length, 4, "original plus uniform8, oq5 and uniform4");
    for (const item of saved.measures) if (item.variant !== "original") assert.ok(item.correct !== undefined, `${item.variant} was built and measured: ${item.error ?? ""}`);
    const keptFolders = saved.measures.filter((item) => item.verdict === "kept").map((item) => item.path);
    const created = after.filter((name) => !before.includes(name));
    assert.deepEqual(created.map((name) => join(modelsDirectory, name)).sort(), keptFolders.sort(), "only the winning variant stays in the Library; rejected builds were removed");
    assert.equal(saved.removed.length, saved.measures.length - 1 - keptFolders.length);
    for (const item of saved.measures) {
      const verdict = item.verdict;
      if (verdict === "kept") assert.ok(item.correct >= original.correct - saved.margin && item.tokensPerSecond > 0);
      if (verdict === "faster-but-worse") assert.ok(item.correct < original.correct - saved.margin);
    }
    report.notes.optimize = { winner, summary, rows: rowsText, chip: saved.chip, notRun: saved.notRun };
    check(`v830: Optimize built oq5/8-bit/4-bit variants of the bf16 model through the Engine, scored all four on ${saved.rows} HellaSwag rows with the real worker and timed greedy decoding; winner ${winner}. ${summary}`);
    void session;
  }
  await finishStudio();
} catch (error) {
  await finishStudio(error);
}
