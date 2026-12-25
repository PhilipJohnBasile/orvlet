// Shared session for the Model Studio whole-app fixtures. Model Studio whole-app acceptance (rows 2807-2825 built by lane n12; specs/model-studio-*.md): the built desktop app in a
// disposable home runs real fine-tunes of a small local model from Settings → Model library → Train and uses Model Studio
// on them: plan, early stopping, background yielding, sweep, workspace, build plan, lineage + replay, licence + card,
// signed bundle publish/tamper/import, adapter soup, and expert route. Only Electron's dialog.showOpenDialog is replaced.
//
//   ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 lane.sh app <you> -- timeout 2400 pnpm exec tsx \
//     tests/fixtures/model-studio-real-app.rows2806-2825.mjs --python <python with mlx-lm> --model <MLX model folder> --out <empty folder> [--only a,b]
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { writeStudioData } from "./model-studio-data.mjs";
import { createDesktopSession, until } from "./worktree-real-app-helpers.mjs";

const exec = promisify(execFile);
const { values } = parseArgs({ options: { python: { type: "string" }, model: { type: "string" }, instruct: { type: "string" }, gguf: { type: "string" }, rows: { type: "string" }, out: { type: "string" }, only: { type: "string" } } });
const env = (name) => process.env[name];
export const python = resolve(values.python ?? env("ORVLET_STUDIO_PYTHON"));
export const sourceModel = resolve(values.model ?? env("ORVLET_STUDIO_MODEL"));
export const out = resolve(values.out ?? env("ORVLET_TEST_OUT_DIR"));
const onlyList = values.only ?? env("ORVLET_STUDIO_ONLY");
const only = onlyList ? new Set(onlyList.split(",")) : undefined;
export const wants = (part) => !only || only.has(part);
await mkdir(out, { recursive: true });
export const report = { checks: [], errors: [], notes: {} };
export const check = (line) => { report.checks.push(line); process.stderr.write(`ok: ${line}\n`); };
export const delay = (ms) => new Promise((done) => setTimeout(done, ms));

export const { lawFile, cookFile, overfitFile, lawHeldOut, evalFile } = await writeStudioData(join(out, "data"));

const fixture = await createAcpHome(1);
const original = fixture.home;
fixture.home = await realpath(fixture.home);
fixture.workspace = await realpath(fixture.workspace);
for (const [name, value] of Object.entries(fixture.env)) if (typeof value === "string" && value.startsWith(original)) fixture.env[name] = fixture.home + value.slice(original.length);
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const dataRoot = join(fixture.home, ".orvlet");
await writeFile(join(dataRoot, "v2", "setting.json"), JSON.stringify({ chromiumHardwareAcceleration: false, computerUseEnabled: false, voiceInputEnabled: false, companionPetEnabled: false, settingsSyncFirstRunPromptHandled: true, lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }], recentProjects: [fixture.workspace] }));
const modelsDirectory = join(dataRoot, "models");
await mkdir(modelsDirectory, { recursive: true });
const folder = basename(sourceModel);
await exec("cp", ["-cR", sourceModel, join(modelsDirectory, folder)]);
const modelId = `orvlet/${folder}`;
// An instruction-tuned model (judge, teacher, overlay subject) and benchmark rows, when the part needs them.
const instructSource = values.instruct ?? env("ORVLET_STUDIO_INSTRUCT");
export const instructFolder = instructSource ? basename(resolve(instructSource)) : undefined;
if (instructSource) await exec("cp", ["-cR", resolve(instructSource), join(modelsDirectory, instructFolder)]);
export const instructId = instructFolder ? `orvlet/${instructFolder}` : undefined;
// An optional GGUF chat model for the convert recipe (rows 2953).
const ggufSource = values.gguf ?? env("ORVLET_STUDIO_GGUF");
const ggufFolder = ggufSource ? resolve(ggufSource) : undefined;
const ggufFile = ggufFolder ? (await readdir(ggufFolder)).find((name) => name.endsWith(".gguf")) : undefined;
if (ggufFolder && ggufFile) await exec("cp", ["-c", join(ggufFolder, ggufFile), join(modelsDirectory, ggufFile)]);
export const ggufId = ggufFile ? `orvlet/${ggufFile}` : undefined;
export const benchmarkRows = (values.rows ?? env("ORVLET_STUDIO_ROWS")) ? resolve(values.rows ?? env("ORVLET_STUDIO_ROWS")) : undefined;
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const training = join(dataRoot, "training");

/** The adapter id of a finished fine-tune (its job id: the name plus a suffix). */
export async function adapterIdOf(name) {
  const jobs = JSON.parse(await readFile(join(training, "jobs.json"), "utf8"));
  const job = jobs.filter((entry) => entry.kind === "train" && entry.name === name).at(-1);
  assert.ok(job, `no fine-tune named ${name}`);
  return job.id;
}

export { assert, exec, fixture, dataRoot, modelsDirectory, folder, modelId, escape, training, readFile, readdir, writeFile, mkdir, rm, cp, stat, join, until };
export const session = createDesktopSession(fixture, "Orvlet model studio", report, { launchTimeoutMs: 180_000, appDirectory: true });

/** Launches the app, opens Train with the add-on Python and returns the handles the fixtures share. */
export async function openStudio() {
  const page = await session.launch();
  const engineInfo = await session.app.evaluate(({ app }) => ({ appPath: app.getAppPath(), packaged: app.isPackaged }));
  const engineCandidate = join(engineInfo.appPath, "resources", "orvlet-engine", "orvlet-engine");
  report.notes.engine = { ...engineInfo, candidate: engineCandidate, exists: existsSync(engineCandidate) };
  await session.app.evaluate(({ dialog }) => {
    const state = { queue: [], calls: 0 };
    globalThis.__n12Dialog = state;
    dialog.showOpenDialog = async () => { state.calls += 1; const next = state.queue.shift(); return next ? { canceled: false, filePaths: [next] } : { canceled: true, filePaths: [] }; };
  });
  const answer = (path) => session.app.evaluate((_, value) => { globalThis.__n12Dialog.queue.push(value); }, path);
  await answer(python);
  // The six-page Settings has no Model library entry: the palette opens the Models sheet on that section (P2-1).
  await page.getByRole("button", { name: "Command palette" }).first().click();
  await page.keyboard.type("model library");
  const section = page.getByTestId("command-center-setting-section:modelLibrary");
  await section.waitFor({ timeout: 30_000 });
  await section.click();
  await page.getByTestId("model-library-tab-library").click();
  await page.getByTestId("model-library-load").first().waitFor({ timeout: 120_000 });
  await page.getByTestId("model-library-tab-train").click();
  await page.getByTestId("train-addon-choose").click();
  const newJob = page.getByTestId("train-new");
  await newJob.waitFor({ timeout: 180_000 });
  const studio = page.getByTestId("train-studio");
  await studio.waitFor({ timeout: 30_000 });
  check("Train accepted the add-on Python and showed New fine-tune and Model Studio");
  const fill = (label, value) => newJob.getByRole("textbox", { name: label, exact: true }).fill(String(value));

  const readJobs = async () => JSON.parse(await readFile(join(training, "jobs.json"), "utf8"));
  const setForm = async ({ file, name, iterations, learningRate = "0.0001", batch = 4, every = 10, extra = {} }) => {
    await newJob.getByTestId("train-base-model").click({ timeout: 120_000 });
    await page.getByRole("option", { name: new RegExp(escape(modelId), "u") }).click();
    await answer(file);
    await newJob.getByTestId("train-choose-dataset").click();
    const validation = newJob.getByTestId("train-dataset-validation");
    await until(async () => (await validation.getAttribute("data-ok").catch(() => null)) === "true", "dataset validated", 60_000);
    for (const [label, value] of [["Iterations", iterations], ["Batch size", batch], ["Learning rate", learningRate], ["Max sequence length", 64], ["Validate every", every], ["Validation batches", -1], ["Checkpoint every", 20], ["Layers", 8], ...Object.entries(extra)]) await fill(label, value);
    await fill("Adapter name", name);
  };
  const startAndWait = async (name, { wait = true, timeout = 600_000 } = {}) => {
    await until(async () => !(await newJob.getByTestId("train-start").isDisabled()), "Start enabled", 60_000);
    await newJob.getByTestId("train-start").click();
    const job = page.locator(`[data-testid="train-job"]`).filter({ hasText: name }).first();
    await job.waitFor({ timeout: 120_000 });
    if (!wait) return job;
    await until(async () => ["completed", "failed", "stopped"].includes((await job.getAttribute("data-state")) ?? ""), `${name} finished`, timeout);
    assert.equal(await job.getAttribute("data-state"), "completed", (await job.innerText()).slice(0, 600));
    return job;
  };
  const adapterIds = async () => (await readdir(join(dataRoot, "adapters")).catch(() => [])).filter((n) => !n.startsWith("."));

  return { page, studio, newJob, answer, fill, readJobs, setForm, startAndWait, adapterIds };
}

/** Records a failure (when given), closes the app, writes the report and sets the exit code. */
export async function finishStudio(error) {
  if (error) {
    report.errors.push(String(error?.stack ?? error));
    if (session.page) await session.page.screenshot({ path: join(out, "failure.png") }).catch(() => {});
    process.exitCode = 1;
  }
  report.appLogTail = session.logs.join("").split("\n").slice(-60);
  await Promise.race([session.close(), delay(30_000)]);
  session.kill();
  // Receipts keep the evidence, not the person's home path (privacy rule for committed receipts).
  const scrub = (text) => text.replaceAll(process.env.HOME ?? "", "$HOME").replace(/\/Users\/[A-Za-z0-9._-]+/gu, "$HOME");
  const clean = JSON.parse(JSON.stringify(report), (_key, value) => (typeof value === "string" ? scrub(value) : value));
  await writeFile(join(out, "report.json"), `${JSON.stringify(clean, null, 2)}\n`);
  if (!process.exitCode) await fixture.cleanup().catch(() => {});
  process.stderr.write(`${process.exitCode ? "FAILED" : "PASSED"}: ${report.checks.length} checks; report ${join(out, "report.json")}\n`);
}
