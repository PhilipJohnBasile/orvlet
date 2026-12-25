// Studio S-1 (specs/studio.md): in the real app a fine-tune is made in Train before any project exists. Studio opens from the sidebar
// View menu and from the command palette; the job sits in the automatic Imported project; a project is created and the job moved into
// it (it leaves Imported); deleting the project returns it. Real MLX fine-tune of a small model, as in the Model Studio fixtures.
//
//   ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 lane.sh app <you> -- timeout 1800 pnpm exec tsx \
//     tests/fixtures/studio-real-app.s1.mjs --python <python with mlx-lm> --model <small MLX model> --out <empty folder>
import { assert, check, dataRoot, finishStudio, join, lawFile, openStudio, readFile, report, until, out } from "./model-studio-session.mjs";

try {
  const { page, newJob, setForm, startAndWait } = await openStudio();
  await setForm({ file: lawFile, name: "law-v1", iterations: 20, learningRate: "0.0001", batch: 4, extra: { "Stop early after": 0, "Max sequence length": 256 } });
  // The short law answers keep too few tokens once prompts are masked; this fixture is about Studio, so train on the whole text.
  const mask = newJob.getByRole("switch", { name: "Learn only the answers" });
  if ((await mask.getAttribute("aria-checked")) === "true") await mask.click();
  await startAndWait("law-v1");
  check("A real fine-tune (law-v1) finished before any Studio project existed");

  // Back to the conversation, then Studio from the sidebar View menu.
  await page.getByText("Back to workspace", { exact: true }).click();
  await page.getByTestId("sidebar-view-menu").click();
  await page.getByTestId("sidebar-view-studio").click();
  const studio = page.getByTestId("studio");
  await studio.waitFor({ timeout: 60_000 });
  const imported = studio.locator('[data-testid="studio-project"][data-imported="true"]');
  await imported.waitFor({ timeout: 30_000 });
  await studio.getByTestId("studio-home").waitFor({ timeout: 30_000 });
  await imported.click();
  assert.equal(await studio.getByTestId("studio-project-title").innerText(), "Imported");
  const runs = studio.getByTestId("studio-tab-runs");
  await runs.waitFor({ timeout: 30_000 });
  await runs.click();
  assert.match(await studio.getByTestId("studio-main").innerText(), /law-v1/u);
  assert.ok(await studio.getByTestId("studio-tab-runs").count() === 1, "Runs tab exists because it has content");
  assert.equal(await studio.getByTestId("studio-tab-evals").count(), 0, "no empty Evals tab");
  await page.screenshot({ path: join(out, "01-imported.png") });
  check("Studio opened from the sidebar: the pre-existing job is in Imported, and only tabs with content are shown");

  // Create a project and move the job into it.
  await studio.getByRole("textbox", { name: "Project name" }).fill("Law helper");
  await studio.getByRole("textbox", { name: "Project goal" }).fill("Answer short legal questions better");
  await studio.getByTestId("studio-create-project").click();
  await until(async () => (await studio.getByTestId("studio-project-title").innerText()) === "Law helper", "the new project selected", 30_000);
  assert.equal(await studio.getByTestId("studio-empty").count(), 1, "a new project is empty");
  await imported.click();
  await runs.click();
  await studio.getByRole("combobox", { name: /Move law-v1 to a project/u }).selectOption({ label: "Law helper" });
  // The job was Imported's only run, so its Runs tab disappears (no empty tabs); the adapter stays in Imported.
  await until(async () => (await runs.count()) === 0, "the job left Imported", 30_000);
  await studio.locator('[data-testid="studio-project"]', { hasText: "Law helper" }).click();
  await runs.waitFor({ timeout: 30_000 });
  await runs.click();
  await until(async () => (await studio.getByTestId("studio-main").innerText()).includes("law-v1"), "the job in the project", 30_000);
  const saved = JSON.parse(await readFile(join(dataRoot, "training", "studio", "projects.json"), "utf8"));
  const project = saved.records.find((record) => record.name === "Law helper");
  assert.equal(project.goal, "Answer short legal questions better");
  assert.equal(project.jobIds.length, 1);
  await page.screenshot({ path: join(out, "02-project.png") });
  check("A project was created and the job moved into it; the store file holds it and Imported no longer shows it");

  // The palette opens Studio too, and deleting the project returns the job to Imported.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Command palette" }).first().click();
  await page.keyboard.type("open studio");
  await page.keyboard.press("Enter");
  await studio.waitFor({ timeout: 30_000 });
  await studio.locator('[data-testid="studio-project"]', { hasText: "Law helper" }).click();
  await studio.getByTestId("studio-delete-project").click();
  await until(async () => (await studio.getByTestId("studio-project-title").innerText()) === "Imported", "back on Imported", 30_000);
  await runs.waitFor({ timeout: 30_000 });
  await runs.click();
  await until(async () => (await studio.getByTestId("studio-main").innerText()).includes("law-v1"), "the job back in Imported", 30_000);
  assert.equal((JSON.parse(await readFile(join(dataRoot, "training", "studio", "projects.json"), "utf8"))).records.length, 0);
  report.notes.studio = { projectGoal: project.goal };
  check("Studio opened from the command palette; deleting the project returned its job to Imported and deleted nothing");
  await finishStudio();
} catch (error) {
  await finishStudio(error);
}
