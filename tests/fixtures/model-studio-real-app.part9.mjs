// Model Studio whole-app acceptance, part 9 (Studio S-7): asynchronous RL scored by an audited verifier command. A verifier script and a
// gold set are audited in the Verifier lab (a strict verifier is usable; a verifier that passes everything is refused and not offered as a
// reward), then a real run uses the audited verifier as the reward: the real Engine writes rollouts, every rollout is scored by the script
// (counted in a log the script appends to), and the Train card draws the reward curve.
//
//   ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 lane.sh app <you> -- timeout 1800 pnpm exec tsx \
//     tests/fixtures/model-studio-real-app.part9.mjs --python <python with mlx-lm> --model <small MLX model> --out <empty folder>
import { assert, check, dataRoot, join, modelId, openStudio, finishStudio, python, readFile, report, until, wants, writeFile, out } from "./model-studio-session.mjs";

const WORDS = ["amber", "birch", "cedar", "dune", "ember", "fjord", "grove", "harbor"];
try {
  const { page, studio, answer } = await openStudio();
  if (wants("rlverifier")) {
    const calls = join(out, "data", "verifier-calls.log");
    const script = join(out, "data", "format-verifier.py");
    await writeFile(script, [
      "import json, re, sys",
      "s = json.load(sys.stdin)",
      "s = s.get('sample', s)",
      `open(${JSON.stringify(calls)}, 'a').write('1\\n')`,
      "digit = re.search(r'(\\d)\\.?$', s['expected']).group(1)",
      "ok = 'codeword' in s['completion'].lower() and re.search(r'(?<!\\d)' + digit + r'(?!\\d)', s['completion']) is not None",
      "sys.exit(0 if ok else 1)",
      "",
    ].join("\n"));
    const goldRows = [
      ...WORDS.map((word, i) => ({ sample: { prompt: `Say the codeword number ${i}.`, completion: i % 2 ? `The codeword is ${word} ${i}.` : `The codeword number ${i} is ${word}.`, expected: `The codeword is ${word} ${i}.` }, label: "good" })),
      ...["Sure! Here you go.", "I do not know.", "Codeword: amber", "The word is amber 4.", "amber 0", "The codeword is amber.", "Hello there", "Number 3."].map((completion, i) => ({ sample: { prompt: `Say the codeword number ${i}.`, completion, expected: `The codeword is ${WORDS[i]} ${i}.` }, label: "bad" })),
    ];
    await writeFile(calls, "");
    const goldFile = join(out, "data", "format-gold.jsonl");
    await writeFile(goldFile, goldRows.map((row) => JSON.stringify(row)).join("\n"));

    // ---- Audit: a strict verifier is usable; one that passes everything is refused.
    const lab = page.getByTestId("train-verifier-lab");
    await lab.scrollIntoViewIfNeeded();
    const audit = async (command, limit) => {
      await lab.getByLabel("Verifier command").fill(command);
      await lab.getByLabel("Gold set", { exact: true }).fill(goldFile);
      await lab.getByLabel("False-positive limit").fill(limit);
      await lab.getByTestId("verifier-lab-audit-run").click();
      const result = lab.getByTestId("verifier-lab-result-audit");
      await until(async () => /Verdict/u.test(await result.innerText().catch(() => "")), `audit of ${command}`, 300_000);
      return (await result.innerText()).replace(/\s+/gu, " ");
    };
    const strict = await audit(`${python} ${script}`, "0.1");
    assert.match(strict, /Verdict: usable/u, strict);
    const lenient = await audit("/usr/bin/true", "0.1");
    assert.doesNotMatch(lenient, /Verdict: usable/u, lenient);
    check(`Verifier lab: the format verifier is usable (${strict.slice(0, 160)}) and a verifier that passes everything is refused`);

    // ---- RL with the audited verifier as the reward.
    const rows = Array.from({ length: 36 }, (_, i) => JSON.stringify({ prompt: `Say the codeword number ${i % 8}.`, completion: `The codeword is ${WORDS[i % 8]} ${i % 8}.` })).join("\n");
    const file = join(out, "data", "rl-codewords.jsonl");
    await writeFile(file, rows);
    const panel = studio.getByTestId("train-async-rl");
    await panel.scrollIntoViewIfNeeded();
    const reward = panel.getByRole("combobox", { name: "RL reward" });
    await reward.focus();
    await until(async () => (await reward.locator("option").count()) > 1, "the usable audit listed", 30_000);
    const options = await reward.locator("option").allInnerTexts();
    assert.ok(options.some((text) => /Verifier/u.test(text)), `a usable audit is offered as a reward: ${options.join(" | ")}`);
    assert.equal(options.filter((text) => /Verifier/u.test(text)).length, 1, "only the usable audit is offered");
    await reward.selectOption({ index: options.findIndex((text) => /Verifier/u.test(text)) });
    await panel.getByRole("combobox", { name: "RL base model" }).selectOption(modelId);
    await answer(file);
    await panel.getByTestId("train-async-rl-dataset").click();
    await panel.getByRole("textbox", { name: "RL adapter name" }).fill("rl-verified");
    await panel.getByRole("textbox", { name: "RL batches" }).fill("8");
    await panel.getByRole("textbox", { name: "RL learning rate" }).fill("0.0001");
    await panel.getByTestId("train-async-rl-start").click();
    const record = panel.getByTestId("train-async-rl-record");
    await until(async () => ["completed", "failed", "stopped"].includes((await record.getAttribute("data-state").catch(() => null)) ?? ""), "the RL run finished", 900_000);
    assert.equal(await record.getAttribute("data-state"), "completed", (await record.innerText()).slice(0, 800));
    const text = (await record.innerText()).replace(/\s+/gu, " ");
    assert.match(text, /Reward: audited verifier [0-9a-f]{12} \(false-positive rate \d/u, text);
    const curve = panel.getByTestId("train-async-rl-reward-curve");
    await curve.waitFor({ timeout: 30_000 });
    const points = (await curve.getAttribute("data-points")).split(",").map(Number);
    assert.equal(points.length, 8);
    assert.ok(points.every((value) => value >= 0 && value <= 1), `rewards are pass rates: ${points}`);
    assert.ok(points.some((value) => value > 0), `the verifier passed some rollouts, so the curve carries a learning signal: ${points}`);
    const saved = JSON.parse(await readFile(join(dataRoot, "training", "studio", "async-rl.json"), "utf8"));
    const run = (Array.isArray(saved) ? saved : saved.records).find((item) => item.name === "rl-verified");
    assert.equal(run.reward.kind, "verifier");
    assert.equal(run.reward.verifierErrors ?? 0, 0, "no verifier call errored or timed out, so every zero is a real fail");
    const verifierCalls = (await readFile(calls, "utf8")).trim().split("\n").length;
    assert.ok(verifierCalls >= 8 * 16 + 8 + 16, `the script scored every rollout and held-out answer (${verifierCalls} calls, 128 rollouts + 8 held-out per evaluation)`);
    await page.screenshot({ path: join(out, "rl-verified.png") });
    report.notes.rlVerifier = { curve: points, verifierCalls, heldOut: run.heldOut, reward: run.reward };
    check(`S-7: the real run was scored by the audited verifier (${verifierCalls} script calls); reward curve per batch ${points.map((p) => p.toFixed(2)).join(", ")}`);
  }
  await finishStudio();
} catch (error) {
  await finishStudio(error);
}
