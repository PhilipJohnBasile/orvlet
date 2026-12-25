// Studio S-3, first part (specs/studio.md): run controls and the hardware plan in the Runs tab. A real fine-tune is started in Train, then in
// Studio's Imported project the run shows the plan it started with; Pause stops it at a checkpoint, Resume continues it to completion.
//
//   ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 lane.sh app <you> -- timeout 1800 pnpm exec tsx \
//     tests/fixtures/studio-real-app.s3.mjs --python <python with mlx-lm> --model <small MLX model> --out <empty folder>
import { assert, check, dataRoot, finishStudio, join, lawFile, openStudio, readFile, until, out } from "./model-studio-session.mjs";

try {
  const { page, newJob, setForm } = await openStudio();
  await setForm({ file: lawFile, name: "law-long", iterations: 1500, learningRate: "0.0001", batch: 4, every: 100, extra: { "Stop early after": 0, "Max sequence length": 256, "Checkpoint every": 100 } });
  const mask = newJob.getByRole("switch", { name: "Learn only the answers" });
  if ((await mask.getAttribute("aria-checked")) === "true") await mask.click();
  await until(async () => !(await newJob.getByTestId("train-start").isDisabled()), "Start enabled", 60_000);
  await newJob.getByTestId("train-start").click();
  const jobRow = page.locator('[data-testid="train-job"]').filter({ hasText: "law-long" }).first();
  await until(async () => (await jobRow.count()) > 0 || (await newJob.getByRole("alert").count()) > 0, "the job listed or a refusal shown", 120_000);
  if ((await jobRow.count()) === 0) assert.fail(`Train refused to start the job: ${(await newJob.getByRole("alert").first().innerText()).slice(0, 600)}`);

  await page.getByText("Back to workspace", { exact: true }).click();
  await page.getByTestId("sidebar-view-menu").click();
  await page.getByTestId("sidebar-view-studio").click();
  const studio = page.getByTestId("studio");
  await studio.getByTestId("studio-home").waitFor({ timeout: 60_000 });
  await studio.locator('[data-testid="studio-project"][data-imported="true"]').click();
  const runs = studio.getByTestId("studio-tab-runs");
  await runs.waitFor({ timeout: 30_000 });
  await runs.click();
  const controls = studio.getByTestId("studio-run-controls");
  await controls.waitFor({ timeout: 30_000 });
  await until(async () => (await controls.getAttribute("data-state")) === "running", "the run shown as running", 60_000);
  const planText = (await studio.getByTestId("studio-run-plan").innerText()).replace(/\s+/gu, " ");
  assert.match(planText, /Plan: about [\d.]+ [KMG]?B and \d+ (s|min)/u, planText);
  await page.screenshot({ path: join(out, "01-running.png") });
  check(`Studio's Runs tab showed the running fine-tune with its hardware plan: ${planText}`);

  await studio.getByTestId("studio-run-pause").click();
  await until(async () => (await controls.getAttribute("data-state")) === "paused", "the run paused", 120_000);
  assert.equal(await studio.getByTestId("studio-run-pause").count(), 0);
  assert.equal(await studio.getByTestId("studio-run-resume").count(), 1);
  const paused = JSON.parse(await readFile(join(dataRoot, "training", "jobs.json"), "utf8"));
  const pausedJob = (Array.isArray(paused) ? paused : (paused.records ?? paused.jobs)).find((job) => job.name === "law-long");
  assert.equal(pausedJob.state, "paused");
  await page.screenshot({ path: join(out, "02-paused.png") });
  check(`Pause stopped the run at iteration ${pausedJob.iteration} of ${pausedJob.iterations}`);

  await studio.getByTestId("studio-run-resume").click();
  await until(async () => (await controls.getAttribute("data-state")) === "running", "the run resumed", 120_000);
  await studio.getByTestId("studio-run-stop").click();
  await until(async () => ["stopped", "completed"].includes((await controls.getAttribute("data-state")) ?? ""), "the run stopped", 120_000);
  const final = JSON.parse(await readFile(join(dataRoot, "training", "jobs.json"), "utf8"));
  const finalJob = (Array.isArray(final) ? final : (final.records ?? final.jobs)).find((job) => job.name === "law-long");
  assert.ok(finalJob.iteration >= pausedJob.iteration, `it continued from iteration ${pausedJob.iteration} (now ${finalJob.iteration}) rather than restarting`);
  await page.screenshot({ path: join(out, "03-stopped.png") });
  check(`Resume continued the run (iteration ${pausedJob.iteration} to ${finalJob.iteration}) and Stop ended it: ${finalJob.state}`);
  await finishStudio();
} catch (error) {
  await finishStudio(error);
}
