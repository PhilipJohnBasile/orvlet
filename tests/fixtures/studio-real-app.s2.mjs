// Studio S-2 (specs/studio.md): "Make a model better at my task" in the real app. From Studio Home a person describes the task, picks a
// base model and an examples file (validated at once), sees the hardware plan for this Mac, starts training, and lands on the new project,
// where the result card reports the adapter, the held-out loss at the first and last check, and where it is saved. Real MLX fine-tune.
//
//   ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 lane.sh app <you> -- timeout 1800 pnpm exec tsx \
//     tests/fixtures/studio-real-app.s2.mjs --python <python with mlx-lm> --model <small MLX model> --out <empty folder>
import { assert, check, dataRoot, finishStudio, join, modelId, openStudio, readFile, report, until, writeFile, out } from "./model-studio-session.mjs";

const TOPICS = ["tenant", "landlord", "contract", "warranty", "invoice", "refund", "deadline", "witness"];
try {
  const { page, answer } = await openStudio();
  const heldOutRows = Array.from({ length: 12 }, (_, i) => JSON.stringify({
    prompt: `Question ${100 + i}: what should a ${TOPICS[(i + 3) % 8]} do first?`,
    completion: `The ${TOPICS[(i + 3) % 8]} should first read the written agreement carefully, note every date and amount in it, and keep a copy of all related messages before taking any further step.`,
  })).join("\n");
  const rows = Array.from({ length: 48 }, (_, i) => JSON.stringify({
    prompt: `Question ${i}: what should a ${TOPICS[i % 8]} do first?`,
    completion: `The ${TOPICS[i % 8]} should first read the written agreement carefully, note every date and amount in it, and keep a copy of all related messages before taking any further step.`,
  })).join("\n");
  const file = join(out, "data", "support-examples.jsonl");
  await writeFile(file, rows);
  await writeFile(join(out, "data", "held-out.jsonl"), heldOutRows);
  await writeFile(join(out, "data", "broken.jsonl"), "not json at all\n");

  await page.getByText("Back to workspace", { exact: true }).click();
  await page.getByTestId("sidebar-view-menu").click();
  await page.getByTestId("sidebar-view-studio").click();
  const studio = page.getByTestId("studio");
  await studio.getByTestId("studio-home").waitFor({ timeout: 60_000 });
  assert.match(await studio.getByTestId("studio-home").innerText(), /What do you want to do\?/u);
  assert.equal(await studio.getByTestId("studio-outcome-better").count(), 1);
  await page.screenshot({ path: join(out, "01-home.png") });
  check("Studio opens on Home asking one question, offering only the outcome whose flow is built");

  await studio.getByTestId("studio-outcome-better").click();
  const flow = studio.getByTestId("studio-flow-better");
  await flow.getByRole("textbox", { name: "Your task" }).fill("Answer short legal questions carefully");
  await flow.getByRole("combobox", { name: "Base model" }).selectOption({ label: modelId });
  assert.equal(await flow.getByTestId("studio-step-check").isDisabled(), true, "no data file yet");
  await answer(join(out, "data", "broken.jsonl"));
  await flow.getByTestId("studio-choose-data").click();
  await flow.getByTestId("studio-data-check").waitFor({ timeout: 30_000 });
  assert.equal(await flow.getByTestId("studio-data-check").getAttribute("data-ok"), "false");
  assert.equal(await flow.getByTestId("studio-step-check").isDisabled(), true, "a file with problems cannot go on");
  await answer(file);
  await flow.getByTestId("studio-choose-data").click();
  await until(async () => (await flow.getByTestId("studio-data-check").getAttribute("data-ok").catch(() => null)) === "true", "the good file accepted", 30_000);
  assert.match(await flow.getByTestId("studio-data-check").innerText(), /48 examples/u);
  await flow.getByTestId("studio-step-check").click();
  const plan = flow.getByTestId("studio-plan");
  await plan.waitFor({ timeout: 60_000 });
  assert.equal(await plan.getAttribute("data-fits"), "true");
  const planText = (await plan.innerText()).replace(/\s+/gu, " ");
  assert.match(planText, /Memory: about .* while training/u);
  assert.match(planText, /Time: about/u);
  await page.screenshot({ path: join(out, "02-plan.png") });
  check("Step 1 refused a broken file and accepted 48 examples; step 2 showed this Mac's memory and time plan", { plan: planText.slice(0, 400) });

  await flow.getByTestId("studio-step-train").click();
  await flow.getByTestId("studio-start-training").click();
  await until(async () => (await studio.getByTestId("studio-project-title").innerText().catch(() => "")) === "Answer short legal questions carefully", "the new project page", 60_000);
  await until(async () => (await studio.getByTestId("studio-progress").count()) > 0 || (await studio.getByTestId("studio-result").count()) > 0, "progress or result shown", 60_000);
  await page.screenshot({ path: join(out, "03-training.png") });
  const result = studio.getByTestId("studio-result");
  await until(async () => (await result.count()) > 0 || (await studio.getByTestId("studio-failed").count()) > 0, "the fine-tune finished", 900_000);
  assert.equal(await studio.getByTestId("studio-failed").count(), 0, (await studio.getByTestId("studio-main").innerText()).slice(0, 500));
  const text = (await result.innerText()).replace(/\s+/gu, " ");
  assert.match(text, /Made: /u);
  assert.match(text, /Held-out loss [\d.]+ at step \d+ and [\d.]+ at step \d+: it (improved|did not improve)/u);
  assert.match(text, /Saved in your adapter library as /u);
  for (const label of ["Use it", "Compare", "Publish"]) assert.ok(text.includes(label), label);
  await page.screenshot({ path: join(out, "04-result.png") });

  // S-5: compare the adapter with its base model on held-out examples the run never saw.
  await answer(join(out, "data", "held-out.jsonl"));
  await studio.getByTestId("studio-compare-run").click();
  const compared = studio.getByTestId("studio-compare-result");
  await compared.waitFor({ timeout: 600_000 });
  const verdict = await compared.getAttribute("data-verdict");
  const compareText = (await compared.innerText()).replace(/\s+/gu, " ");
  assert.match(compareText, /Base model [\d.]+, adapter [\d.]+ \(token overlap with your reference answers, out of 100, on 12 examples\)/u);
  assert.match(compareText, /Difference [+-][\d.]+ points, give or take [\d.]+/u);
  const baseScore = Number(await compared.getAttribute("data-base"));
  const adapterScore = Number(await compared.getAttribute("data-adapter"));
  if (verdict === "better") assert.ok(adapterScore > baseScore);
  if (verdict === "worse") assert.ok(adapterScore < baseScore);
  const evals = JSON.parse(await readFile(join(dataRoot, "training", "studio", "run-evals.json"), "utf8")).records;
  assert.equal(evals.length, 1);
  assert.equal(evals[0].rows, 12);
  assert.equal(evals[0].verdict, verdict);
  await page.screenshot({ path: join(out, "05-compare.png") });
  check(`S-5: the adapter was compared with its base model on 12 held-out examples through the real Engine: ${compareText.slice(0, 300)}`, { verdict, baseScore, adapterScore });

  const jobs = JSON.parse(await readFile(join(dataRoot, "training", "jobs.json"), "utf8"));
  const list = Array.isArray(jobs) ? jobs : (jobs.records ?? jobs.jobs ?? []);
  const job = list.find((item) => item.kind === "train");
  assert.equal(job.state, "completed");
  const projects = JSON.parse(await readFile(join(dataRoot, "training", "studio", "projects.json"), "utf8")).records;
  assert.equal(projects.length, 1);
  assert.equal(projects[0].name, "Answer short legal questions carefully");
  assert.deepEqual(projects[0].jobIds, [job.id]);
  assert.equal(projects[0].baseModel, modelId);
  report.notes.result = { text, validLoss: job.validLoss };
  check("Training started from the flow, the job sits in the new project, and the result card reported the adapter and its held-out loss without overclaiming", { text: text.slice(0, 500) });
  await finishStudio();
} catch (error) {
  await finishStudio(error);
}
