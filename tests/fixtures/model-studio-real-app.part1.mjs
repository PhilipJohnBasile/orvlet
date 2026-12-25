// Model Studio whole-app acceptance, part 1 (rows 2807-2811, 2815, 2816, 2818, 2822, 2823; specs/model-studio-*.md): the built
// desktop app in a disposable home runs real fine-tunes of a small local model from Settings → Model library → Train and
// uses Model Studio on them. Only Electron's dialog.showOpenDialog is replaced.
//
//   ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 lane.sh app <you> -- timeout 2400 pnpm exec tsx \
//     tests/fixtures/model-studio-real-app.part1.mjs --python <python with mlx-lm> --model <MLX model folder> --out <empty folder> [--only a,b]
import { adapterIdOf, assert, instructId, exec, dataRoot, training, readFile, join, until, out, report, check, delay, wants, lawFile, cookFile, overfitFile, lawHeldOut, openStudio, finishStudio } from "./model-studio-session.mjs";

try {
  const { page, studio, newJob, answer, setForm, startAndWait, readJobs, adapterIds } = await openStudio();
  // ---- Rows 2808 + 2811: plan before the run, early stopping with the stop reason, plan against the measured run.
  await setForm({ file: overfitFile, name: "overfit-1", iterations: 300, learningRate: "0.0001", batch: 2, every: 10, extra: { "Stop early after": 3, "Early-stop minimum gain": 0 } });
  const plan = newJob.getByTestId("train-plan");
  await plan.waitFor({ timeout: 60_000 });
  report.notes.planFirst = { basis: await plan.getAttribute("data-basis"), text: await newJob.getByTestId("train-plan-summary").innerText() };
  assert.equal(report.notes.planFirst.basis, "rough-default", "no finished job yet, so the plan says it is a rough default");
  assert.match(report.notes.planFirst.text, /peak .* per step .* in total/u);
  check(`2808: before any job the plan reads "${report.notes.planFirst.text}" (rough default)`);
  // ---- Row 2807: elicit-versus-train pre-flight before any training.
  if (wants("preflight")) {
    const preflight = page.getByTestId("train-preflight");
    await answer(lawHeldOut);
    await preflight.getByTestId("train-preflight-choose-set").click();
    await preflight.getByRole("textbox", { name: "Canon", exact: true }).fill("Finish each legal sentence the way the examples do.");
    await preflight.getByRole("textbox", { name: "Verifier pattern" }).fill("\\.$");
    await preflight.getByTestId("train-preflight-run").click();
    const result = preflight.getByTestId("train-preflight-result");
    await result.waitFor({ timeout: 900_000 });
    const arms = await result.locator("tr[data-testid^=train-preflight-arm-]").allInnerTexts();
    assert.equal(arms.length, 4, `three scored arms and the planned fine-tune: ${arms}`);
    await result.getByTestId("train-preflight-arm-train").waitFor();
    const advice = await result.getByTestId("train-preflight-advice").innerText();
    await result.getByTestId("train-preflight-dont").click();
    await until(async () => (await result.getAttribute("data-decision")) === "dont-train", "decision recorded", 20_000);
    const saved = JSON.parse(await readFile(join(training, "studio", "preflights.json"), "utf8")).records[0];
    report.notes.preflight = { arms: arms.map((a) => a.replace(/\s+/gu, " ")), advice, decision: saved.decision, plan: saved.plan };
    assert.equal(saved.decision, "dont-train");
    assert.equal(saved.arms.length, 3);
    check(`2807: pre-flight scored base/canon/verify-repair on 12 held-out prompts (${arms.map((a) => a.replace(/\s+/gu, " ")).join(" | ")}) beside the planned fine-tune cost; advice: "${advice}"; "Don't train" recorded`);
    await preflight.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(out, "preflight.png") });
  }
  const overfit = await startAndWait("overfit-1");
  const progress = await overfit.getByTestId("train-job-progress").innerText();
  const savedOverfit = (await readJobs()).find((j) => j.name === "overfit-1");
  report.notes.earlyStop = { stopReason: savedOverfit.stopReason, bestIteration: savedOverfit.bestIteration, iteration: savedOverfit.iteration, detail: savedOverfit.detail, plan: savedOverfit.plan, trainedSeconds: savedOverfit.trainedSeconds, peak: savedOverfit.peakMemoryBytes };
  assert.equal(savedOverfit.stopReason, "earlyStop", `the run stopped early: ${JSON.stringify(report.notes.earlyStop)}`);
  assert.ok(savedOverfit.iteration < 300 && savedOverfit.bestIteration <= savedOverfit.iteration);
  await overfit.getByTestId("train-early-stop-reason").waitFor({ timeout: 10_000 });
  assert.ok(await overfit.getByTestId("train-loss-best-marker").count());
  assert.match(await overfit.getByTestId("train-early-stop-reason").innerText(), /Stopped early: held-out loss stopped improving\. Kept the evaluation at iteration \d+/u);
  check(`2811: early stop at iteration ${savedOverfit.iteration} of 300, kept best evaluation ${savedOverfit.bestIteration}; chart marker and reason shown (${progress})`);
  await overfit.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(out, "early-stop.png") });
  const profile = await overfit.getByTestId("train-job-memory-profile").innerText().catch(() => "");
  report.notes.planVsRun = profile.split("\n").filter((l) => l.startsWith("Plan vs run"));
  assert.equal(report.notes.planVsRun.length, 3, `three Plan vs run lines: ${profile}`);
  check(`2808: after the run the job shows the plan against the measurement: ${report.notes.planVsRun.join(" | ")}`);
  await newJob.scrollIntoViewIfNeeded();
  const second = newJob.getByTestId("train-plan");
  await until(async () => (await second.getAttribute("data-basis").catch(() => null)) === "measured-history", "plan calibrated from the finished job", 60_000);
  report.notes.planSecond = await newJob.getByTestId("train-plan-summary").innerText();
  check(`2808: with a finished job the plan calibrates from it: "${report.notes.planSecond}"`);

  // ---- Law and cooking experts (also the parents for the soup, route, lineage and bundle checks).
  await setForm({ file: lawFile, name: "law-v1", iterations: 60, learningRate: "0.0001", batch: 4, extra: { "Stop early after": 0 } });
  await startAndWait("law-v1");
  await setForm({ file: cookFile, name: "cook-v1", iterations: 12000, learningRate: "0.0001", batch: 4, every: 500, extra: { "Stop early after": 0, "Checkpoint every": 500 } });

  // ---- Row 2809: yield to interactive use while cook-v1 trains.
  if (wants("background")) {
    const toggle = page.getByTestId("train-background");
    await toggle.getByRole("checkbox").click();
    await toggle.getByRole("textbox", { name: "Idle seconds before training resumes" }).fill("6");
    await toggle.getByRole("textbox", { name: "Idle seconds before training resumes" }).blur();
    await until(async () => (await toggle.getAttribute("data-idle-only")) === "true", "idle-only on", 20_000);
    await delay(7_000); // be idle for longer than the threshold before starting
    const job = await startAndWait("cook-v1", { wait: false });
    await until(async () => /iteration [1-9]\d*/iu.test(await job.getByTestId("train-job-progress").innerText().catch(() => "")), "iterations reported", 240_000);
    // A real (posted) mouse movement: it resets the HID idle time the app reads, as a user touching the Mac would.
    await exec("swiftc", ["-o", join(out, "nudge-input"), join(import.meta.dirname, "nudge-input.swift")]);
    await exec(join(out, "nudge-input"), []);
    await until(async () => ["paused", "pausing"].includes((await job.getAttribute("data-state")) ?? ""), "paused for user activity", 30_000);
    await until(async () => (await job.getAttribute("data-state")) === "paused", "paused", 60_000);
    const atPause = await job.getByTestId("train-job-progress").innerText();
    const pausedDetail = await job.innerText();
    assert.match(pausedDetail, /Paused while you use the Mac/u);
    const iterationAtPause = Number((atPause.match(/Iteration (\d+) of/u) ?? [])[1]);
    report.notes.background = { atPause, pausedDetail: pausedDetail.slice(0, 300), iterationAtPause };
    check(`2809: a touch of the keyboard (a posted mouse movement) paused cook-v1 at "${atPause}": "Paused while you use the Mac"`);
    const cookJob = async () => (await readJobs()).find((j) => j.name === "cook-v1");
    await until(async () => { const j = await cookJob(); return Boolean(j) && ["queued", "running", "restarting", "completed"].includes(j.state) && j.iteration > iterationAtPause; }, "resumed after idle", 180_000);
    const resumedAt = Date.now();
    await until(async () => ["completed", "failed"].includes((await cookJob()).state), "cook-v1 finished", 1_200_000);
    assert.equal((await cookJob()).state, "completed", JSON.stringify(await cookJob()).slice(0, 500));
    const savedCook = (await readJobs()).find((j) => j.name === "cook-v1");
    report.notes.background.resume = savedCook.resume;
    report.notes.background.finalIteration = savedCook.iteration;
    assert.equal(savedCook.iteration, 12000, "no steps were lost: the job reached its full 12000 iterations");
    assert.ok(savedCook.resume, "the job records how it resumed");
    check(`2809: after ${Math.round((Date.now() - resumedAt) / 1000)} s of finishing from idle the job resumed (${savedCook.resume.mode}) from iteration ${savedCook.resume.iteration} and completed all 12000 iterations`);
    await toggle.getByRole("checkbox").click();
    await until(async () => (await toggle.getAttribute("data-idle-only")) === "false", "idle-only off", 20_000);
  } else {
    await startAndWait("cook-v1");
  }

  // ---- Row 2810: sweep over two learning rates on the law data.
  if (wants("sweep")) {
    await setForm({ file: lawFile, name: "sweep", iterations: 40, learningRate: "0.0001", batch: 4, extra: { "Stop early after": 0 } });
    const sweep = page.getByTestId("train-sweep");
    await sweep.getByRole("textbox", { name: "Sweep learning rates" }).fill("0.00005, 0.0002");
    await until(async () => !(await sweep.getByTestId("train-sweep-start").isDisabled()), "Run sweep enabled", 30_000);
    await sweep.getByTestId("train-sweep-start").click();
    const table = sweep.getByTestId("train-sweep-table").first();
    await table.waitFor({ timeout: 60_000 });
    await until(async () => ["completed", "failed"].includes((await table.getAttribute("data-state")) ?? ""), "sweep finished", 900_000);
    assert.equal(await table.getAttribute("data-state"), "completed", await table.innerText());
    const winner = await table.getAttribute("data-winner");
    const record = JSON.parse(await readFile(join(training, "studio", "sweeps.json"), "utf8")).records[0];
    report.notes.sweep = record.cells.map((c) => ({ settings: c.settings, loss: c.heldOutLoss, kept: c.adapterKept, state: c.state }));
    assert.ok(winner && record.cells.every((c) => c.state === "completed"));
    const best = record.cells.reduce((a, b) => (b.heldOutLoss < a.heldOutLoss ? b : a));
    assert.equal(String(best.index), winner, "the winner has the lowest held-out loss");
    const adapters = await adapterIds();
    const winnerId = record.cells.find((c) => c.index === best.index).jobId;
    const loserId = record.cells.find((c) => c.index !== best.index).jobId;
    assert.ok(adapters.includes(winnerId) && !adapters.includes(loserId), `only the winner's adapter remains: ${adapters.join(",")}`);
    check(`2810: sweep of 2 learning rates ran one at a time; run ${winner} won on held-out loss ${best.heldOutLoss.toFixed(4)}; its adapter was kept and the other removed`);
    await sweep.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(out, "sweep.png") });
  }

  // ---- Rows 2822 + 2823: workspace and build plan.
  await studio.scrollIntoViewIfNeeded();
  if (wants("studio")) {
    for (const section of ["runs", "models"]) await studio.getByTestId(`train-studio-${section}`).waitFor({ timeout: 30_000 });
    const items = await studio.getByTestId("train-studio-item").allInnerTexts();
    assert.ok(items.some((t) => /law-v1/u.test(t) && /adapter/u.test(t)) && items.some((t) => /cook-v1/u.test(t)));
    assert.ok(await studio.getByTestId("train-studio-next").count());
    const resources = await studio.getByTestId("train-studio-resources").innerText();
    assert.match(resources, /This Mac has [\d.]+ GiB of memory\./u);
    assert.match(resources, /Orvlet Engine is not running|Orvlet Engine is running/u);
    report.notes.workspace = { items: items.length, resources };
    check(`2822: the workspace lists ${items.length} entries across Data/Runs/Models/Evals with next steps; resources: ${resources.replace(/\n/gu, " ")}`);
    const next = studio.getByTestId("train-studio-next").first();
    await next.click();
    await page.screenshot({ path: join(out, "studio-next-step.png") });
    await studio.getByRole("textbox", { name: "Model goal" }).fill("make it better at answering our support tickets");
    await studio.getByTestId("train-studio-plan-make").click();
    const result = studio.getByTestId("train-studio-plan-result");
    await result.waitFor({ timeout: 30_000 });
    assert.equal(await result.getAttribute("data-intent"), "improve");
    for (const id of ["data", "train", "eval", "threshold"]) await result.getByTestId(`train-studio-step-${id}`).waitFor();
    const stepStates = await result.locator("li").evaluateAll((els) => els.map((el) => [el.getAttribute("data-testid"), el.getAttribute("data-status")]));
    report.notes.buildPlan = { text: await result.innerText(), stepStates };
    assert.ok(stepStates.every(([, status]) => ["ready", "needs-download", "unsupported"].includes(status)));
    await studio.getByRole("textbox", { name: "Model goal" }).fill("make the model smaller so it uses less memory");
    await studio.getByTestId("train-studio-plan-make").click();
    await until(async () => (await studio.getByTestId("train-studio-plan-result").getAttribute("data-intent")) === "shrink", "goal reclassified", 30_000);
    check(`2823: "make it better…" planned as improve (${stepStates.map((s) => s.join("=")).join(", ")}); "make the model smaller…" replanned as shrink`);
    await page.screenshot({ path: join(out, "build-plan.png") });
  }

  // ---- Row 2815: lineage graph and replay of law-v1.
  const lineage = studio.getByTestId("train-studio-lineage");
  if (wants("lineage")) {
    await lineage.getByRole("combobox", { name: "Lineage adapter" }).selectOption({ label: "law-v1" });
    const graph = lineage.getByTestId("train-studio-lineage-graph");
    await graph.waitFor({ timeout: 30_000 });
    const kinds = await graph.getByTestId("train-studio-node").evaluateAll((els) => els.map((el) => el.getAttribute("data-kind")));
    for (const kind of ["model", "data", "run", "adapter"]) assert.ok(kinds.includes(kind), `${kind} node: ${kinds}`);
    const text = await graph.innerText();
    assert.match(text, /dataset [0-9a-f]{12}/u);
    assert.match(text, /adapter [0-9a-f]{12}/u);
    assert.match(text, /recipe [0-9a-f]{12}/u);
    await graph.getByTestId("train-studio-replay").first().click();
    await until(async () => (await graph.getByTestId("train-studio-replay-verdict").count()) > 0, "replay judged", 600_000);
    const verdict = graph.getByTestId("train-studio-replay-verdict").first();
    const kind = await verdict.getAttribute("data-verdict");
    report.notes.replay = { verdict: kind, text: await verdict.innerText() };
    assert.ok(["byte-identical", "measured-equal"].includes(kind), report.notes.replay.text);
    check(`2815: lineage of law-v1 shows model → data → run → adapter with hashes; replaying its recorded recipe gave "${kind}" (${report.notes.replay.text.slice(0, 160)})`);
    await page.screenshot({ path: join(out, "lineage.png") });
  }

  const licenceCardRefresh = async () => {
    await studio.getByTestId("train-studio-card-make").click();
    await studio.getByTestId("train-studio-card").waitFor({ timeout: 30_000 });
  };
  // ---- Row 2816: licence gate and model card.
  if (wants("licence")) {
    await lineage.getByRole("combobox", { name: "Lineage adapter" }).selectOption({ label: "law-v1" });
    const licence = studio.getByTestId("train-studio-licence");
    await licence.getByRole("combobox", { name: "Intended use of derived models" }).selectOption("redistribute");
    await until(async () => (await licence.getAttribute("data-use")) === "redistribute", "use saved", 20_000);
    await setForm({ file: lawFile, name: "refused-job", iterations: 10, extra: { "Stop early after": 0 } });
    // The instruction-tuned model carries the Gemma terms (not a permissive licence), so sharing a derivative of it is refused.
    await newJob.getByTestId("train-base-model").click();
    await page.getByRole("option", { name: new RegExp(instructId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u") }).click();
    await newJob.getByTestId("train-start").click();
    const refusal = page.getByRole("alert").filter({ hasText: /blocked/u }).first();
    await refusal.waitFor({ timeout: 30_000 });
    const refusalText = await refusal.innerText();
    report.notes.licenceRefusal = refusalText;
    check(`2816: with intended use "sharing" the app refused to create a derived model: "${refusalText.slice(0, 200)}"`);
    assert.match(refusalText, /blocked/u);
    await licence.getByRole("combobox", { name: "Intended use of derived models" }).selectOption("personal");
    await until(async () => (await licence.getAttribute("data-use")) === "personal", "use back to personal", 20_000);
    await licence.getByTestId("train-studio-card-make").click();
    const card = licence.getByTestId("train-studio-card");
    await card.waitFor({ timeout: 30_000 });
    const cardText = await readFile(join(dataRoot, "adapters", await adapterIdOf("law-v1"), "MODEL_CARD.md"), "utf8");
    for (const needle of ["# law-v1", "## Parents and licence", "## Data sources", "law.jsonl", "## Recipe", "## Measured scores", "Final training loss", "Adapter weights SHA-256"]) assert.ok(cardText.includes(needle), needle);
    report.notes.card = { outcome: await card.getAttribute("data-outcome"), head: cardText.split("\n").slice(0, 14) };
    check(`2816: MODEL_CARD.md written beside law-v1 with parents, data sources, recipe and measured scores; licence check for personal use: ${report.notes.card.outcome}`);
    await page.screenshot({ path: join(out, "licence-card.png") });
  }


  // ---- Row 2818: standard benchmark for law-v1 against its parent.
  if (wants("benchmark")) {
    await lineage.getByRole("combobox", { name: "Lineage adapter" }).selectOption({ label: "law-v1" });
    const bench = studio.getByTestId("train-benchmark");
    await bench.waitFor({ timeout: 30_000 });
    await bench.getByRole("combobox", { name: "Benchmark" }).selectOption("hellaswag");
    await bench.getByRole("textbox", { name: "Benchmark rows" }).fill("20");
    await bench.getByTestId("train-benchmark-fetch").click();
    await until(async () => /Downloaded 20 rows from Rowan\/hellaswag/u.test(await bench.getByTestId("train-benchmark-note").innerText().catch(() => "")), "sample downloaded", 90_000);
    await bench.getByTestId("train-benchmark-run").click();
    const record = bench.getByTestId("train-benchmark-record").first();
    await record.waitFor({ timeout: 1_800_000 });
    const line = await record.innerText();
    const file = JSON.parse(await readFile(join(dataRoot, "adapters", await adapterIdOf("law-v1"), "BENCHMARKS.json"), "utf8"));
    assert.equal(file.records[0].rows, 20);
    assert.ok(file.records[0].parent && file.records[0].model);
    await licenceCardRefresh();
    const card = await readFile(join(dataRoot, "adapters", await adapterIdOf("law-v1"), "MODEL_CARD.md"), "utf8");
    assert.match(card, /HellaSwag/u);
    report.notes.benchmark = { line, record: file.records[0] };
    check(`2818: HellaSwag (20 real rows) scored for law-v1 and its parent through the worker; saved to BENCHMARKS.json beside MODEL_CARD.md and shown: "${line}"`);
    await page.screenshot({ path: join(out, "benchmark.png") });
  }

  await finishStudio();
} catch (error) {
  await finishStudio(error);
}
