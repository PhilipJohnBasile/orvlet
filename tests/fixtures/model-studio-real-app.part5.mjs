// Model Studio whole-app acceptance, part 5 (row 2821): asynchronous RL with the resident Orvlet Engine. A real Engine
// writes rollouts with the real small model while the MLX trainer updates a LoRA adapter; each update is hot-swapped
// into later rollouts. Run twice, overlapped and one stage at a time, so the overlap and its wall-clock effect are measured.
//
//   ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 lane.sh app <you> -- timeout 1800 pnpm exec tsx \
//     tests/fixtures/model-studio-real-app.part5.mjs --python <python with mlx-lm> --model <small MLX model> --out <empty folder>
import { assert, check, dataRoot, join, modelId, openStudio, finishStudio, readdir, readFile, report, until, wants, writeFile, out } from "./model-studio-session.mjs";

const WORDS = ["amber", "birch", "cedar", "dune", "ember", "fjord", "grove", "harbor"];
try {
  const { page, studio, answer } = await openStudio();
  if (wants("asyncrl")) {
    const rows = Array.from({ length: 36 }, (_, i) => JSON.stringify({ prompt: `Say the codeword number ${i % 8}.`, completion: `The codeword is ${WORDS[i % 8]} ${i % 8}.` })).join("\n");
    const file = join(out, "data", "rl-codewords.jsonl");
    await writeFile(file, rows);
    const panel = studio.getByTestId("train-async-rl");
    await panel.scrollIntoViewIfNeeded();
    const runs = {};
    for (const [name, pipelined] of [["rl-pipe", true], ["rl-seq", false]]) {
      await panel.getByRole("combobox", { name: "RL base model" }).selectOption(modelId);
      await answer(file);
      await panel.getByTestId("train-async-rl-dataset").click();
      await panel.getByRole("textbox", { name: "RL adapter name" }).fill(name);
      await panel.getByRole("textbox", { name: "RL batches" }).fill("8");
      const overlap = panel.getByRole("checkbox", { name: "Overlap generation and training" });
      if ((await overlap.getAttribute("aria-checked")) !== String(pipelined)) await overlap.click();
      await panel.getByTestId("train-async-rl-start").click();
      const record = panel.getByTestId("train-async-rl-record");
      await until(async () => ((await record.innerText().catch(() => "")).startsWith(`${name}:`)), `${name} shown`, 60_000);
      await until(async () => ["completed", "failed", "stopped"].includes((await record.getAttribute("data-state").catch(() => null)) ?? ""), `${name} finished`, 900_000);
      assert.equal(await record.getAttribute("data-state"), "completed", (await record.innerText()).slice(0, 800));
      const saved = JSON.parse(await readFile(join(dataRoot, "training", "studio", "async-rl.json"), "utf8"));
      runs[name] = (Array.isArray(saved) ? saved : saved.records ?? saved.items ?? []).find((item) => item.name === name);
      assert.ok(runs[name], "the run was saved");
      await page.screenshot({ path: join(out, `${name}.png`) });
    }
    const pipe = runs["rl-pipe"];
    const seq = runs["rl-seq"];
    const versions = pipe.rollouts.sort((a, b) => a.batch - b.batch).map((r) => r.policyVersion);
    assert.ok(pipe.overlapSeconds > 0, `rollouts overlapped training (${pipe.overlapSeconds} s)`);
    assert.equal(seq.overlapSeconds, 0, "the sequential run never overlaps");
    assert.ok(versions.some((version) => version > 0), `later rollouts used trained adapters: ${versions}`);
    assert.ok(pipe.updates.filter((u) => !u.skipped).length >= 1, "at least one update changed the adapter");
    const adapters = (await readdir(join(dataRoot, "adapters"))).filter((n) => !n.startsWith("."));
    assert.ok(adapters.includes("rl-pipe") && adapters.includes("rl-seq"), `the final adapters are in the library: ${adapters}`);
    assert.ok(!adapters.some((n) => /^rl-(pipe|seq)-s\d+$/u.test(n)), "intermediate adapters were removed");
    report.notes.asyncrl = { pipelined: { seconds: pipe.seconds, overlapSeconds: pipe.overlapSeconds, versions, heldOut: pipe.heldOut, losses: pipe.updates.map((u) => u.loss) }, sequential: { seconds: seq.seconds, heldOut: seq.heldOut, versions: seq.rollouts.map((r) => r.policyVersion) } };
    check(`2821: the Engine wrote rollouts while the trainer updated: overlapped run ${pipe.seconds.toFixed(0)} s with ${pipe.overlapSeconds.toFixed(1)} s of overlap (policy versions per batch ${versions.join(",")}), sequential baseline ${seq.seconds.toFixed(0)} s; held-out reward ${pipe.heldOut.base.toFixed(3)} -> ${pipe.heldOut.final.toFixed(3)} (overlapped), ${seq.heldOut.base.toFixed(3)} -> ${seq.heldOut.final.toFixed(3)} (sequential)`);
  }
  await finishStudio();
} catch (error) {
  await finishStudio(error);
}
