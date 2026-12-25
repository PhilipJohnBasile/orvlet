// Artifact-comment dictation in the source desktop (specs/voice-input.md "Comment fields" and
// "Shortcuts"): a Markdown file written by a task opens as an artifact; Comment on artifact shows
// the dictation mic; the mic button, the default toggle shortcut and a user binding of Ctrl+M recorded
// in Settings → Shortcuts all start dictation in the focused comment field, not in the composer.
// No microphone and no recognizer are used: the unpackaged test switch
// ORVLET_VOICE_TEST_MICROPHONE=denied makes Main report the microphone as denied without asking
// macOS, so each start ends in the comment field's own inline problem notice. Real dictation needs
// the owner's microphone (see the row receipt). Disposable profile, mock keychain, scripted model.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const model = await startFakeModel([]);
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
const notes = join(fixture.workspace, "notes.md");
model.script.push(
  { toolCall: { id: "write_notes", name: "Write", arguments: { file_path: notes, content: "# Release notes\n\n- Faster parser.\n" } } },
  { text: ["Notes written."] },
);
fixture.env.ORVLET_VOICE_TEST_MICROPHONE = "denied";
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
await writeFile(
  join(directory, ".orvlet/v2/setting.json"),
  JSON.stringify({ chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true, lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }], recentProjects: [fixture.workspace] }),
);
const report = { directory, scope: "Source Electron; artifact Comment on artifact form; mic button, ⇧⌘. and a Ctrl+M binding recorded in Settings → Shortcuts route dictation to the comment field; microphone reported denied by the unpackaged test switch (no microphone, no recognizer, no macOS prompt)", checks: [], errors: [], passed: false };
let app, page;
const check = async (name) => {
  report.checks.push(name);
  console.log(`[voice-comment] ✔ ${name}`);
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
};
const form = () => page.getByTestId("review-comment-form");
const formProblem = () => form().getByTestId("dictation-problem");
const anyProblems = () => page.getByTestId("dictation-problem");
async function openCommentForm() {
  await page.getByTestId("artifact-comment").filter({ visible: true }).first().click();
  await form().waitFor();
  await waitFor(async () => await page.evaluate(() => document.activeElement?.getAttribute("data-testid")) === "review-comment-field", "the comment field has focus");
}
async function closeCommentForm() {
  await form().getByRole("button", { name: "Cancel", exact: true }).click();
  await waitFor(async () => (await form().count()) === 0, "comment form closed");
}
async function expectProblemInCommentOnly(label) {
  await waitFor(async () => (await formProblem().count()) === 1, `${label}: the comment field shows the dictation problem`);
  assert.equal(await formProblem().getAttribute("data-dictation-problem"), "permissionDenied");
  assert.equal(await anyProblems().count(), 1, `${label}: no other dictation target reacted`);
}

try {
  ({ app, page } = await launchDesktop(fixture, "Orvlet voice comment"));
  page.on("pageerror", (error) => report.errors.push(error.message));
  const composer = page.getByTestId("v4-composer-input");
  await composer.fill("Write the release notes.");
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
  await waitFor(() => approveOnceIfAsked(page).then((asked) => asked || page.getByText("Notes written.", { exact: true }).count()), "Write approval or completion", 45_000);
  await page.getByText("Notes written.", { exact: true }).waitFor({ timeout: 45_000 });
  assert.match(await readFile(notes, "utf8"), /Faster parser/u);
  // The Write row is inside the collapsed "Worked for …" group of the finished turn.
  const openArtifact = page.getByTestId("open-artifact").first();
  if (!(await openArtifact.isVisible().catch(() => false))) await page.getByText(/^Worked for /u).first().click();
  if (!(await openArtifact.isVisible({ timeout: 2_000 }).catch(() => false))) {
    await page.getByText(/notes\.md/u).first().click().catch(() => undefined);
  }
  await openArtifact.click();
  await openCommentForm();
  await waitFor(async () => (await form().getByTestId("review-comment-dictation").count()) === 1, "the comment field's mic");
  assert.equal(await page.getByTestId("v4-composer-dictation").count(), 1, "the composer has its own mic");
  await page.screenshot({ path: join(directory, "artifact-comment-mic.png"), timeout: 5_000 });
  await check("An artifact opened from a Write result shows Comment on artifact with its own dictation mic beside the composer's");

  await form().getByTestId("review-comment-dictation").click();
  await expectProblemInCommentOnly("mic button");
  await page.screenshot({ path: join(directory, "artifact-comment-problem.png"), timeout: 5_000 });
  await formProblem().getByTestId("dictation-dismiss").click();
  await check("The comment mic starts dictation for the comment field; the denied microphone is reported inline under that field only");

  await page.getByTestId("review-comment-field").press("Meta+Shift+Period");
  await expectProblemInCommentOnly("⇧⌘.");
  await formProblem().getByTestId("dictation-dismiss").click();
  await closeCommentForm();
  await check("The default toggle shortcut ⇧⌘. pressed in the focused comment field starts dictation there");

  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Keyboard Shortcuts", exact: true }).click();
  await page.getByTestId("settings-shortcuts-section").waitFor();
  const row = page.getByTestId("settings-shortcut-row-toggleDictation");
  await row.scrollIntoViewIfNeeded();
  await row.getByTestId("settings-shortcut-edit-toggleDictation-0").click();
  await page.keyboard.press("Control+M");
  // ⌃M is Open Model Menu by default: the conflict check asks before taking it over.
  const steal = page.getByTestId("settings-shortcut-steal-toggleDictation");
  await waitFor(async () => (await steal.count()) > 0 || /⌃\s*M/u.test(await row.innerText()), "Ctrl+M recorded or a conflict shown");
  if (await steal.count()) {
    report.conflict = (await row.innerText()).replace(/\s+/gu, " ").trim();
    await steal.click();
  }
  await waitFor(async () => /⌃\s*M/u.test(await row.innerText()) && (await steal.count()) === 0, "Ctrl+M bound to Start or stop dictation");
  report.toggleDictationRow = (await row.innerText()).replace(/\s+/gu, " ").trim();
  await page.getByTestId("settings-back-button").click();
  await composer.waitFor();
  const stored = JSON.parse(await readFile(join(directory, ".orvlet/v2/setting.json"), "utf8"));
  report.storedBinding = stored.shortcutBindings?.toggleDictation ?? null;
  await check(`Settings → Keyboard Shortcuts bound Ctrl+M to Start or stop dictation after the conflict prompt (${report.conflict ?? "no conflict"}); stored ${JSON.stringify(report.storedBinding)}`);

  await openCommentForm();
  await page.getByTestId("review-comment-field").press("Control+M");
  await expectProblemInCommentOnly("Ctrl+M");
  await formProblem().getByTestId("dictation-dismiss").click();
  await page.getByTestId("review-comment-field").fill("Mention the parser speedup in the summary.");
  await page.getByTestId("review-comment-save").click();
  await waitFor(async () => (await page.getByTestId("artifact-comments-open").filter({ hasText: "Comments (1)" }).count()) === 1, "the comment is saved");
  await check("Ctrl+M in the focused artifact comment field starts dictation there; the comment saves afterwards");

  assert.deepEqual(report.errors, []);
  assert.equal(await quitDesktop(app), 0);
  app = undefined;
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(directory, "failure.png"), timeout: 5_000 }).catch(() => {});
    await writeFile(join(directory, "failure-ui.txt"), await page.locator("body").innerText({ timeout: 3_000 }).catch(() => ""));
  }
} finally {
  if (app) await quitDesktop(app).catch(() => app.process().kill("SIGKILL"));
  await model.close().catch(() => {});
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, directory, checks: report.checks.length, failure: report.failure?.split("\n")[0] }));
}
if (!report.passed) process.exitCode = 1;
