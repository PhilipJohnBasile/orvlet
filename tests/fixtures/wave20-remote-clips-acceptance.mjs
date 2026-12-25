// Row 1053: real Electron SSH wizard → SFTP deployment → remote FileEditor → base Host Clips.
// Run only after the build owner supplies a coherent candidate and grants the native/SSH slot.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchWave20Desktop, prepareWave20Home, verifyWave20Isolation, waitFor, waitForWave20EditorFocus } from "./wave20-editor-library-helpers.mjs";
import { assertRemoteDeployment, captureRemoteClipsIdentity, connectRemoteClipsUi, editorRouteHandle, exists, ownedRemoteProcesses, readPersistedRemoteIdentity, sha256, startRemoteClipsSshd } from "./wave20-remote-clips-helpers.mjs";

assert.equal(process.platform, "darwin");
assert.equal(process.arch, "arm64");
const root = fileURLToPath(new URL("../../", import.meta.url));
const sourceRoot = resolve(process.env.ORVLET_WAVE20_SOURCE_ROOT ?? root);
const desktopPath = resolve(process.env.ORVLET_WAVE20_DESKTOP_DIR ?? join(sourceRoot, "packages/desktop"));
const output = resolve(process.env.ORVLET_FIXTURE_OUTPUT ?? await mkdtemp(join(tmpdir(), "orvlet-remote-clips-")));
await mkdir(output, { recursive: true });
const fileName = "wave20-remote-clip-note.txt";
const originalText = "Before: WAVE20_REMOTE_SELECTION :After";
const selectedText = "WAVE20_REMOTE_SELECTION";
const localOriginal = "LOCAL_CONTROL_FILE_MUST_REMAIN_UNCHANGED";
const title = "Wave20 base Host clip for remote editor";
const template = "remote ${1:subject} from ${2:origin}";
const rendered = "remote EDITOR_VALUE from BASE_LOCAL_HOST";
const insertedText = originalText.replace(selectedText, rendered);
const report = {
  row: 1053, verifier: "ledger_acceptance_review", reviewKind: "author-runtime-candidate",
  sourceRoot, desktopPath, output, passed: false, referenceMatched: false, capabilityAccepted: false,
  phase: "preflight", checks: [], pageErrors: [], consoleDiagnostics: [],
  scope: "Actual macOS source Electron connects through its SSH wizard to an independent disposable OpenSSH/SFTP server, uploads the candidate's remote runtime, opens a remote file through its real Host, creates and resolves a base Local Host clip with placeholders, proves unsaved insertion and immediate Undo, then explicitly saves through the remote editor and verifies remote identity and local-library reuse.",
  limitations: [
    "The SSH server runs on loopback under this macOS account with a separate HOME and disposable project; this does not qualify an external SSH machine or Linux server.",
    "The fixture reads mounted FileEditor routing props as supporting evidence; all connection, Clips and editor actions use the actual UI. No services or editor handles are injected or invoked by the fixture.",
    "No external model inference, provider account, catalog, tunnel or relay is used; the local scripted provider receives no agent turn.",
    "This is source Electron acceptance, not an installed, signed, notarized or published package gate.",
    "Prior local editor and terminal Clips receipts remain separate evidence; this fixture qualifies the missing remote editor path.",
  ],
};
let app;
let page;
let appChild;
let sshd;
let model;
let fixture;
const checkpoint = async (phase) => {
  report.phase = phase;
  await writeFile(join(output, "run.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`row1053 remote clips: ${phase}`);
};
const killOwnedApp = () => {
  if (!appChild?.pid || appChild.exitCode !== null || appChild.signalCode !== null) return;
  try { process.kill(-appChild.pid, "SIGKILL"); }
  catch { try { process.kill(appChild.pid, "SIGKILL"); } catch {} }
};
process.once("exit", killOwnedApp);
const watchdog = setTimeout(killOwnedApp, 360_000);
const editorText = () => page.evaluate(() => [...document.querySelectorAll('[data-testid="file-editor-content"] .cm-line')].map((line) => line.textContent).join("\n"));
async function openFile(workspace) {
  const row = page.getByTestId(`workspace-item-${workspace}`);
  // While another project's file tree fills the sidebar, its "Back to tasks" returns to the project list.
  const backToTasks = page.getByRole("button", { name: "Back to tasks", exact: true });
  if (await backToTasks.isVisible().catch(() => false)) await backToTasks.click();
  await row.waitFor();
  await row.hover();
  await row.getByRole("button", { name: "Show files", exact: true }).click();
  await page.getByRole("treeitem").filter({ hasText: fileName }).click();
  await page.getByTestId("file-editor-content").waitFor();
}
async function selectRemoteRange() {
  await page.getByTestId("file-editor-content").click();
  await page.keyboard.press("Meta+ArrowUp");
  for (let i = 0; i < originalText.indexOf(selectedText); i++) await page.keyboard.press("ArrowRight");
  for (let i = 0; i < selectedText.length; i++) await page.keyboard.press("Shift+ArrowRight");
  await waitFor(() => page.getByTestId("file-editor-filter").isEnabled(), "real remote editor selection");
}
async function openPicker() {
  await page.getByTestId("file-editor-insert-clip").click();
  const picker = page.getByTestId("terminal-clips");
  await picker.waitFor();
  return picker;
}
async function insertSelectedClip(picker) {
  await picker.getByLabel("Search clips", { exact: true }).fill(title);
  await picker.getByTestId("terminal-clip-item").filter({ hasText: title }).click();
  await picker.getByLabel("subject", { exact: true }).fill("EDITOR_VALUE");
  await picker.getByLabel("origin", { exact: true }).fill("BASE_LOCAL_HOST");
  assert.equal((await picker.getByTestId("terminal-clip-preview").innerText()).trim(), rendered);
  await picker.getByRole("button", { name: "Insert", exact: true }).click();
  await picker.waitFor({ state: "hidden" });
  await waitFor(async () => await editorText() === insertedText, "rendered clip in remote editor buffer");
  await waitForWave20EditorFocus(page);
}
async function quit() {
  if (!app) return;
  await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
  await waitFor(() => appChild.exitCode !== null || appChild.signalCode !== null, "normal desktop exit", 30_000);
  assert.equal(appChild.exitCode, 0);
  await app.close().catch(() => {});
  app = undefined;
}
try {
  report.before = await captureRemoteClipsIdentity({ sourceRoot, desktopPath });
  await checkpoint("coherent candidate and local remote release fingerprinted");
  model = await startFakeModel([]);
  fixture = await prepareWave20Home(model.port, fileName, localOriginal);
  fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
  delete fixture.env.SSH_AUTH_SOCK;
  sshd = await startRemoteClipsSshd({ output, fileName, originalText });
  report.home = fixture.home;
  report.localProject = fixture.workspace;
  report.remote = { home: sshd.home, workspace: sshd.workspace, file: sshd.filePath, port: sshd.port, fingerprint: sshd.fingerprint };
  app = await launchWave20Desktop({ fixture, sourceRoot, desktopPath, name: "Wave20 remote editor Clips" });
  appChild = app.process();
  page = await waitFor(async () => {
    for (const window of app.windows()) if (await window.getByTestId("v4-composer-input").count().catch(() => 0)) return window;
    return false;
  }, "real desktop workspace", 60_000);
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  page.on("console", (entry) => { if (["error", "warning"].includes(entry.type())) report.consoleDiagnostics.push({ type: entry.type(), text: entry.text() }); });
  report.isolation = await verifyWave20Isolation(app, fixture);
  await checkpoint("disposable Electron profile verified before interaction");
  report.remote.connection = await connectRemoteClipsUi(page, sshd, output);
  report.remote.persistedIdentity = await readPersistedRemoteIdentity(fixture.home, sshd);
  report.remote.deployment = await assertRemoteDeployment(sshd, report.before);
  await openFile(sshd.workspace);
  await waitFor(async () => await editorText() === originalText, "actual remote file text");
  const remoteRoute = await editorRouteHandle(page);
  assert.equal(remoteRoute.info.workspaceRoot, sshd.workspace);
  assert.equal(remoteRoute.info.workspaceIdentity, report.remote.persistedIdentity.workspaceIdentity);
  assert.ok(remoteRoute.info.remoteSessionId, "remote editor has a real connected session ID");
  assert.ok([fileName, sshd.filePath].includes(remoteRoute.info.path));
  assert.ok(remoteRoute.info.draftKey.includes(remoteRoute.info.workspaceIdentity), "remote identity keys the editor draft");
  report.remote.editorRoute = remoteRoute.info;
  await page.screenshot({ path: join(output, "remote-editor-connected.png"), fullPage: true });
  report.checks.push({ name: "Actual SSH wizard verifies the owned host key, deploys the exact candidate over SFTP, and opens a real remote editor with the correct persisted identity and connected session.", passed: true });
  await checkpoint("remote deployment and editor routing verified");

  await selectRemoteRange();
  let picker = await openPicker();
  await picker.getByRole("button", { name: "New clip", exact: true }).click();
  await picker.getByLabel("Clip title", { exact: true }).fill(title);
  await picker.getByLabel("Clip content", { exact: true }).fill(template);
  await picker.getByLabel("Where the clip is offered", { exact: true }).selectOption("editor");
  await picker.getByLabel("Trigger", { exact: true }).fill("wave20-remote-editor");
  await picker.getByRole("button", { name: "Save clip", exact: true }).click();
  // The workbench service keeps clips in <Orvlet data folder>/clips.json (ORVLET_DATA_BASE_DIR/.orvlet).
  const localClipsPath = join(fixture.home, ".orvlet/clips.json");
  const remoteClipsPaths = [join(sshd.home, ".orvlet/clips.json"), join(sshd.home, ".orvlet/v2/clips.json")];
  const remoteClipLibraryWritten = async () => (await Promise.all(remoteClipsPaths.map(exists))).some(Boolean);
  const localClips = await waitFor(async () => {
    if (!(await exists(localClipsPath))) return false;
    const saved = JSON.parse(await readFile(localClipsPath, "utf8"));
    return saved.clips?.some((clip) => clip.title === title) ? saved : false;
  }, "base Local Host saves remote editor clip");
  const clip = localClips.clips.find((item) => item.title === title);
  assert.equal(clip.content, template);
  assert.equal(clip.scope, "editor");
  assert.equal((await stat(localClipsPath)).mode & 0o777, 0o600);
  assert.equal(await remoteClipLibraryWritten(), false, "remote Host has no clip library write");
  report.clip = { id: clip.id, title, scope: clip.scope, content: clip.content, localClipsPath, librarySha256: sha256(await readFile(localClipsPath)), remoteLibraryAbsent: true };
  await insertSelectedClip(picker);
  assert.equal(await readFile(sshd.filePath, "utf8"), originalText, "Insert is an unsaved remote buffer change");
  assert.equal(await readFile(fixture.filePath, "utf8"), localOriginal, "local project control remains unchanged");
  assert.equal(await page.getByTestId("file-editor-save").isEnabled(), true);
  await page.screenshot({ path: join(output, "remote-clip-unsaved.png"), fullPage: true });
  report.checks.push({ name: "Creating a clip from the remote editor writes only the base Local Host library; placeholders render and Insert replaces the selected range without saving either file.", passed: true });

  // There is deliberately no intervening click: successful Insert must restore editor focus.
  await page.keyboard.press("Meta+z");
  await waitFor(async () => await editorText() === originalText, "immediate Undo restores the remote selection");
  assert.equal(await page.getByTestId("file-editor-save").isEnabled(), false);
  assert.equal(await readFile(sshd.filePath, "utf8"), originalText);
  await page.screenshot({ path: join(output, "remote-clip-undone.png"), fullPage: true });
  report.checks.push({ name: "Immediate editor Undo reverses the clip as one transaction, clears dirty state and leaves the remote file unchanged.", passed: true });
  await checkpoint("base Host ownership, unsaved insertion and Undo verified");

  await selectRemoteRange();
  picker = await openPicker();
  await insertSelectedClip(picker);
  assert.equal(await readFile(sshd.filePath, "utf8"), originalText);
  await page.getByTestId("file-editor-save").click();
  await waitFor(async () => await readFile(sshd.filePath, "utf8") === insertedText && !(await page.getByTestId("file-editor-save").isEnabled()), "explicit Save writes the remote file");
  assert.equal(await readFile(fixture.filePath, "utf8"), localOriginal);
  await page.getByTestId("file-editor-reload").click();
  await waitFor(async () => await page.getByTestId("file-editor-status").innerText() === "Reloaded from disk.", "actual remote Reload completed");
  await waitFor(async () => await editorText() === insertedText, "saved remote text survives Reload");
  const afterSaveRoute = await editorRouteHandle(page);
  assert.deepEqual(afterSaveRoute.info, remoteRoute.info, "save retains the same remote route");
  await afterSaveRoute.route.dispose();
  report.remote.savedText = insertedText;
  report.remote.savedFileSha256 = sha256(await readFile(sshd.filePath));
  await page.screenshot({ path: join(output, "remote-clip-saved.png"), fullPage: true });
  report.checks.push({ name: "A second insertion stays unsaved until the explicit Save action writes the exact remote file; Reload and editor routing preserve the remote identity and the local control file stays unchanged.", passed: true });

  await openFile(fixture.workspace);
  await waitFor(async () => await editorText() === localOriginal, "local editor control file");
  const localRoute = await editorRouteHandle(page);
  assert.equal(localRoute.info.workspaceRoot, fixture.workspace);
  assert.equal(localRoute.info.workspaceIdentity, null);
  assert.equal(localRoute.info.remoteSessionId, null);
  assert.equal(await localRoute.route.evaluate((local, remote) => local.fileService === remote.fileService, remoteRoute.route), false, "local and remote editors use distinct real file service instances");
  picker = await openPicker();
  await picker.getByLabel("Search clips", { exact: true }).fill(title);
  await picker.getByTestId("terminal-clip-item").filter({ hasText: title }).waitFor();
  await page.screenshot({ path: join(output, "local-base-library-reused.png"), fullPage: true });
  await page.keyboard.press("Escape");
  await picker.waitFor({ state: "hidden" });
  assert.equal(sha256(await readFile(localClipsPath)), report.clip.librarySha256);
  assert.equal(await remoteClipLibraryWritten(), false);
  assert.equal(await readFile(sshd.filePath, "utf8"), insertedText);
  assert.equal(await readFile(fixture.filePath, "utf8"), localOriginal);
  report.localEditorRoute = localRoute.info;
  await localRoute.route.dispose();
  await remoteRoute.route.dispose();
  report.checks.push({ name: "Switching to the local editor reuses the exact clip created remotely through the base Local Host; local and remote file services and editor identities remain distinct.", passed: true });
  assert.equal(model.turnRequests.length, 0);
  assert.deepEqual(report.pageErrors, []);
  await quit();
  await waitFor(async () => (await ownedRemoteProcesses(sshd.home)).length === 0, "remote server closed with desktop", 15_000);
  report.remote.serverExitedAfterAppQuit = true;
  report.after = await captureRemoteClipsIdentity({ sourceRoot, desktopPath });
  assert.deepEqual(report.after, report.before, "source, fixtures, candidate, actual Electron and remote release remained unchanged");
  report.passed = true;
  await checkpoint("passed");
} catch (error) {
  report.failure = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
    report.failureText = await page.locator("body").innerText().catch(() => "");
  }
  await checkpoint("failed");
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  await quit().catch(() => killOwnedApp());
  killOwnedApp();
  const cleanup = await Promise.allSettled([
    (async () => { if (sshd) { await sshd.stop(); await sshd.cleanup(); } })(),
    model?.close(), fixture?.cleanup(),
  ]);
  const failures = cleanup.filter((result) => result.status === "rejected");
  if (failures.length) {
    report.passed = false;
    report.cleanupFailure = failures.map((result) => String(result.reason));
    process.exitCode = 1;
  }
  await checkpoint(report.passed ? "passed" : "finished cleanup");
}
if (!report.passed) process.exitCode = 1;
