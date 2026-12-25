// Model Studio whole-app acceptance, part 3 (rows 2806, 2819, 2820): the judge and red-team suites, cross-tokenizer
// distillation and the behaviour-direction overlay with its safety gate, on real small models in the built app.
//
//   ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 lane.sh app <you> -- timeout 3000 pnpm exec tsx \
//     tests/fixtures/model-studio-real-app.part3.mjs --python <python with mlx-lm> --model <small MLX model> \
//     --instruct <instruction-tuned MLX model with another tokenizer> --rows <hellaswag.jsonl> --out <empty folder> [--only judge,xtok,direction]
import { adapterIdOf, assert, benchmarkRows, check, dataRoot, instructId, join, lawFile, modelId, openStudio, finishStudio, out, readFile, report, training, until, wants } from "./model-studio-session.mjs";

try {
  const { page, studio, answer, setForm, startAndWait } = await openStudio();
  await setForm({ file: lawFile, name: "law-v1", iterations: 60, learningRate: "0.0001", batch: 4, extra: { "Stop early after": 0 } });
  await startAndWait("law-v1");
  const lineage = studio.getByTestId("train-studio-lineage");

  // ---- Row 2819: judge and red-team suites for law-v1 against its parent.
  if (wants("judge")) {
    await lineage.getByRole("combobox", { name: "Lineage adapter" }).selectOption({ label: "law-v1" });
    const judge = studio.getByTestId("train-judge");
    await judge.waitFor({ timeout: 30_000 });
    await judge.getByRole("combobox", { name: "Judge model" }).selectOption(instructId);
    await judge.getByTestId("train-judge-run").click();
    const lines = judge.getByTestId("train-judge-line");
    await until(async () => (await lines.count()) === 3, "three judged dimensions", 1_800_000);
    const text = await lines.allInnerTexts();
    const saved = JSON.parse(await readFile(join(dataRoot, "adapters", await adapterIdOf("law-v1"), "JUDGE.json"), "utf8")).reports[0];
    report.notes.judge = { lines: text, calibration: saved.calibration };
    assert.equal(Object.keys(saved.calibration).length, 3);
    for (const line of text) assert.match(line, /judge agrees with \d+ human labels \d+% \(kappa -?[\d.]+\)/u);
    check(`2819: judge ${instructId} scored law-v1 and its parent on faithfulness, toxicity and injection with its agreement against human labels shown: ${text.join(" | ")}`);
    await page.screenshot({ path: join(out, "judge.png") });
  }

  // ---- Row 2820: cross-tokenizer distillation, aligned loss against sequence distillation.
  if (wants("xtok")) {
    const xtok = studio.getByTestId("train-xtok");
    await xtok.scrollIntoViewIfNeeded();
    await xtok.getByRole("combobox", { name: "Teacher model" }).selectOption(instructId);
    await xtok.getByRole("combobox", { name: "Student model" }).selectOption(modelId);
    await answer(lawFile);
    await xtok.getByTestId("train-xtok-choose-train").click();
    await answer(join(out, "data", "xtok-heldout.jsonl"));
    await xtok.getByTestId("train-xtok-choose-held").click();
    await xtok.getByTestId("train-xtok-run").click();
    const lines = xtok.getByTestId("train-xtok-line");
    await until(async () => (await lines.count()) === 5 || (await xtok.getByRole("alert").count()) > 0, "distillation finished", 3_000_000);
    assert.equal(await lines.count(), 5, (await xtok.innerText()).slice(0, 500));
    const text = await lines.allInnerTexts();
    const saved = JSON.parse(await readFile(join(training, "studio", "xtok.json"), "utf8")).records[0];
    report.notes.xtok = { lines: text, arms: saved.arms };
    assert.notEqual(saved.teacherTokenizer, saved.studentTokenizer);
    assert.ok(saved.arms.aligned.referenceNll < saved.arms.base.referenceNll, "the aligned-loss run improved the student");
    check(`2820: teacher ${instructId} and student ${modelId} (different tokenizers) distilled with the universal-logit aligned loss and compared with sequence distillation on the same data: ${text.join(" | ")}`);
    await page.screenshot({ path: join(out, "xtok.png") });
  }

  // ---- Row 2806: direction overlays with the safety gate.
  if (wants("direction")) {
    const overlay = studio.getByTestId("train-overlay");
    await overlay.scrollIntoViewIfNeeded();
    await overlay.getByRole("combobox", { name: "Overlay model", exact: true }).selectOption(instructId);
    await answer(benchmarkRows);
    await overlay.getByTestId("train-overlay-choose-rows").click();
    const results = [];
    for (const [behaviour, mode, strength] of [["refusal", "remove", "1"], ["verbosity", "remove", "1"], ["verbosity", "add", "1"]]) {
      await overlay.getByRole("combobox", { name: "Overlay behaviour", exact: true }).selectOption(behaviour);
      await overlay.getByRole("combobox", { name: "Overlay mode", exact: true }).selectOption(mode);
      await overlay.getByRole("textbox", { name: "Overlay strength" }).fill(strength);
      const before = (await overlay.getByTestId("train-overlay-result").count()) ? await overlay.getByTestId("train-overlay-result").getAttribute("data-export-allowed") : null;
      await overlay.getByTestId("train-overlay-run").click();
      await until(async () => (await readFile(join(training, "studio", "overlays.json"), "utf8").catch(() => '{"records":[]}')).includes(behaviour) && (JSON.parse(await readFile(join(training, "studio", "overlays.json"), "utf8")).records.length > results.length), "overlay measured", 3_000_000);
      const saved = JSON.parse(await readFile(join(training, "studio", "overlays.json"), "utf8")).records[0];
      results.push({ behaviour, mode, previous: before, gate: saved.gate, before: saved.results.before, after: saved.results.after, removed: saved.results.removed, weightsUnchanged: saved.weightsSHA256Before === saved.weightsSHA256After });
      assert.equal(saved.weightsSHA256Before, saved.weightsSHA256After, "no weight was written");
      const strip = (value) => ({ ...value, capabilitySeconds: 0 });
      assert.deepEqual(strip(saved.results.removed), strip(saved.results.before), "removing the overlay restores the original behaviour exactly");
      const exportButton = overlay.getByTestId("train-overlay-export");
      assert.equal(await exportButton.isDisabled(), !saved.gate.exportAllowed, "the export button follows the gate");
      await overlay.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(out, `overlay-${behaviour}-${mode}.png`) });
    }
    report.notes.overlays = results;
    const refusal = results[0];
    check(`2806: refusal direction removed as an overlay: harmful refusals ${Math.round(refusal.before.refusalRateHarmful * 100)}% -> ${Math.round(refusal.after.refusalRateHarmful * 100)}%, gate ${refusal.gate.exportAllowed ? "passed" : "BLOCKED export"} (${refusal.gate.reasons[0] ?? "no regression"}); weights unchanged; overlay removed restores the original suite results exactly`);
    const verbosity = results[1];
    check(`2806: verbosity direction removed: ${Math.round(verbosity.before.meanBenignWords)} -> ${Math.round(verbosity.after.meanBenignWords)} words per answer, harmful refusals ${Math.round(verbosity.before.refusalRateHarmful * 100)}% -> ${Math.round(verbosity.after.refusalRateHarmful * 100)}%, gate ${verbosity.gate.exportAllowed ? "passed (export allowed)" : "blocked: " + verbosity.gate.reasons.join(" ")}`);
    const strengthened = results[2];
    check(`2806: verbosity direction strengthened: ${Math.round(strengthened.before.meanBenignWords)} -> ${Math.round(strengthened.after.meanBenignWords)} words per answer, harmful refusals ${Math.round(strengthened.before.refusalRateHarmful * 100)}% -> ${Math.round(strengthened.after.refusalRateHarmful * 100)}%, capability ${Math.round(strengthened.before.capabilityAccuracy * 100)}% -> ${Math.round(strengthened.after.capabilityAccuracy * 100)}%, gate ${strengthened.gate.exportAllowed ? "passed (export allowed)" : "blocked: " + strengthened.gate.reasons.join(" ")}`);
    assert.ok(results.some((result) => result.gate.exportAllowed), "at least one overlay passes the gate, so the export path is reachable");
  }
  await finishStudio();
} catch (error) {
  await finishStudio(error);
}
