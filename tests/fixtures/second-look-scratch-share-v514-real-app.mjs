/* oxlint-disable eslint(max-lines) -- One real-app scenario across two isolated profiles; each step depends on the previous state. */
// Real desktop follow-up for ledger rows 1644, 1681 and 1654 (v514 notes) on the checked-out desktop
// build: isolated HOMEs, a mock keychain, --disable-gpu, voice off, no TCC or Keychain, a scripted model
// on 127.0.0.1 for agent turns and side requests.
// - 1644: with Second look on, a clean turn (tests ran, no edit) gets a review and no note; a reviewer
//   reply that asks for a tool is refused (no note, the tool never runs); after Settings turns Second
//   look off, a turn that edits without tests is not reviewed at all.
// - 1681: a turn whose only write is in the task's scratch folder shows no "file changed" summary;
//   deleting the task from the task list removes its scratch folder.
// - 1654: profile A exports a setup with a skill; profile B adds the folder through the plugin store's
//   Add source dialog, installs it through the content review, and a turn in B loads the shared skill
//   with the Skill tool (its instructions come back in the tool result).
// Run: node --import tsx tests/fixtures/second-look-scratch-share-v514-real-app.mjs --receipt <file> --shots <dir>
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const argValue = (name) => {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
};
const receiptPath = argValue("--receipt");
const report = { scope: "Real Electron UI, two isolated profiles, scripted model on 127.0.0.1", checks: [], observations: {}, modelRequests: [], pageErrors: [], nonLocalRequests: [], passed: false };
const check = (text) => {
  report.checks.push(text);
  console.log(`ok - ${text}`);
};
const lastUserText = (body) => {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") {
      const content = messages[index].content;
      return typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part?.text ?? "").join("\n") : "";
    }
  }
  return "";
};
const allText = (body) => JSON.stringify(body.messages ?? []);
const purposeOf = (body) => {
  if (allText(body).includes("careful reviewer looking over a coding assistant")) return "second-look";
  return Array.isArray(body.tools) && body.tools.length ? "agent-turn" : "other-side-request";
};

let workspace = "";
let scratchSeen = null;
let skillToolResult = null;
let skillNameOffered = null;
const REFUSE_PROBE = "reviewer-tool-probe.txt";
const respond = (body) => {
  report.modelRequests.push({ purpose: purposeOf(body), offersTools: true });
  const messages = body.messages ?? [];
  const last = messages.at(-1);
  const user = lastUserText(body);
  const system = allText(body);
  const scratch = /Scratch folder for this task: ([^\s"\\]+)/u.exec(system)?.[1];
  if (last?.role === "tool") {
    if (user.includes("SKILL-TASK")) {
      skillToolResult = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
      return { text: ["Release notes skill used."] };
    }
    if (user.includes("CLEAN-TASK")) return { text: ["The tests ran and passed."] };
    if (user.includes("REFUSE-TASK")) return { text: ["Changed the retry count."] };
    if (user.includes("OFF-TASK")) return { text: ["Changed the timeout."] };
    if (user.includes("SCRATCH-TASK")) return { text: ["Notes saved in the scratch folder."] };
    return { text: ["Done."] };
  }
  if (user.includes("CLEAN-TASK")) return { toolCall: { id: "b1", name: "Bash", arguments: { command: "echo running tests", description: "Run the tests" } } };
  if (user.includes("REFUSE-TASK")) return { toolCall: { id: "w1", name: "Write", arguments: { file_path: join(workspace, "src", "upload.ts"), content: "export const RETRIES = 3;\n" } } };
  if (user.includes("OFF-TASK")) return { toolCall: { id: "w2", name: "Write", arguments: { file_path: join(workspace, "src", "timeout.ts"), content: "export const TIMEOUT = 30;\n" } } };
  if (user.includes("SCRATCH-TASK")) {
    scratchSeen = scratch ?? null;
    if (!scratch) return { text: ["No scratch folder was named."] };
    return { toolCall: { id: "s1", name: "Write", arguments: { file_path: join(scratch, "notes.md"), content: "# Working notes\n" } } };
  }
  if (user.includes("SKILL-TASK")) {
    skillNameOffered = /(team-setup:release-notes|release-notes)/u.exec(system)?.[1] ?? null;
    if (!skillNameOffered) return { text: ["No release-notes skill is available."] };
    return { toolCall: { id: "k1", name: "Skill", arguments: { skill: skillNameOffered } } };
  }
  return { text: ["Fixture answer."] };
};
const respondWithoutTools = (body) => {
  const purpose = purposeOf(body);
  const user = lastUserText(body);
  report.modelRequests.push({ purpose, offersTools: false, userRequest: /"userRequest":"([A-Z]+-TASK)/u.exec(user)?.[1] });
  if (purpose === "second-look") {
    if (user.includes("CLEAN-TASK")) return { text: [JSON.stringify({ note: null })] };
    // A reviewer that tries to use a tool: the reply must be refused and the tool never run.
    if (user.includes("REFUSE-TASK")) return { toolCall: { id: "r1", name: "Write", arguments: { file_path: join(workspace, REFUSE_PROBE), content: "x" } } };
    return { text: [JSON.stringify({ note: "Source change made without running tests.", kind: "skipped-tests" })] };
  }
  return { text: ["Fixture title"] };
};
const fake = await startFakeModel([], { respond, respondWithoutTools });
const secondLookRequests = (task) => report.modelRequests.filter((entry) => entry.purpose === "second-look" && (!task || entry.userRequest === task));

const fixtureA = await createAcpHome(fake.port, undefined, { modelProperties: { contextWindow: 200000 } });
workspace = fixtureA.workspace;
const homeA = fixtureA.home;
const shots = argValue("--shots") ?? join(homeA, "shots");
await mkdir(shots, { recursive: true });
const exportDir = join(homeA, "exports");
await mkdir(exportDir, { recursive: true });
await mkdir(join(workspace, "src"), { recursive: true });
await mkdir(join(homeA, ".orvlet", "skills", "release-notes"), { recursive: true });
await writeFile(join(homeA, ".orvlet", "skills", "release-notes", "SKILL.md"), "---\nname: release-notes\ndescription: Draft release notes from merged changes\n---\nUse git log to list merged changes. RELEASE-NOTES-SKILL-BODY\n");
const writeSettings = (home, project) =>
  writeFile(
    join(home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      desktopChromiumHardwareAccelerationEnabled: false,
      settingsSyncFirstRunPromptHandled: true,
      voiceInputEnabled: false,
      companionPetEnabled: false,
      lastWorkspaceSession: [{ kind: "local", workspacePath: project, workspacePurpose: "project" }],
      recentProjects: [project],
    }),
  );
await writeSettings(homeA, workspace);

let app;
let page;
let appPid;
const isLocalUrl = (url) =>
  /^(?:file:|data:|blob:|about:|chrome|devtools:|orvlet-[a-z]+:|app:)/u.test(url) || /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//u.test(url);
async function launch(fixture, name) {
  ({ app, page } = await launchDesktop(fixture, name));
  appPid = app.process().pid;
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  page.on("request", (request) => {
    if (!isLocalUrl(request.url())) report.nonLocalRequests.push(request.url());
  });
}
const kill = () => {
  if (!appPid) return;
  for (const pid of [-appPid, appPid]) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
};
const watchdog = setTimeout(kill, 1_200_000);
process.once("exit", kill);
async function openSettings(section) {
  if ((await page.getByTestId("settings-back-button").count()) === 0) await page.getByTestId("task-settings-button").click();
  const nav = page.locator(`[data-testid="settings-section-nav-${section}"]`);
  await nav.waitFor({ timeout: 20_000 });
  await nav.click();
}
async function closeSettings() {
  await page.getByTestId("settings-back-button").click();
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 20_000 });
}
async function runTask(prompt, finalText, { newTask = true } = {}) {
  if (newTask) {
    await page.getByTestId("task-new-button").first().click().catch(() => page.keyboard.press("Meta+n"));
    await delay(600);
  }
  await page.getByTestId("v4-composer-input").fill(prompt);
  await page.getByTestId("v4-composer-send").click();
  await waitFor(async () => {
    if (await approveOnceIfAsked(page)) await delay(800);
    return (await page.getByText(finalText, { exact: true }).count()) > 0;
  }, `final text "${finalText}"`, 120_000);
}
const shot = (name) => page.screenshot({ path: join(shots, `${name}.png`) });
const exists = (path) => stat(path).then(() => true, () => false);

try {
  await launch(fixtureA, "Orvlet v514 A");

  // ---- 1644 ----
  await openSettings("agentBehavior");
  const secondLookSwitch = page.getByTestId("settings-second-look-switch");
  await secondLookSwitch.scrollIntoViewIfNeeded();
  await secondLookSwitch.click();
  const secondLookFile = join(homeA, ".orvlet", "second-look.json");
  await waitFor(async () => JSON.parse(await readFile(secondLookFile, "utf8").catch(() => "{}")).enabled?.[workspace] === true, "Second look saved on");
  await closeSettings();

  await runTask("CLEAN-TASK: run the tests", "The tests ran and passed.", { newTask: false });
  await waitFor(async () => secondLookRequests("CLEAN-TASK").length >= 1, "the clean turn was reviewed", 60_000);
  await delay(5_000);
  assert.equal(await page.getByTestId("second-look-note").count(), 0, "no note for a clean turn");
  await shot("1644-clean-turn-no-note");
  check(`1644: Second look on; a clean turn (tests ran, nothing edited) was reviewed (${secondLookRequests("CLEAN-TASK").length} request, no tools offered) and no note appeared above the composer`);

  await runTask("REFUSE-TASK: make uploads retry three times", "Changed the retry count.", { newTask: false });
  await waitFor(async () => secondLookRequests("REFUSE-TASK").length >= 1, "the turn was reviewed", 60_000);
  await delay(5_000);
  assert.equal(await page.getByTestId("second-look-note").count(), 0, "a reviewer reply asking for a tool shows no note");
  assert.equal(await exists(join(workspace, REFUSE_PROBE)), false, "the reviewer's tool call never ran");
  assert.ok(secondLookRequests().every((entry) => !entry.offersTools), "the reviewer was offered no tools");
  await shot("1644-tool-reply-refused");
  check(`1644: the reviewer's reply asked for a Write tool call; it was refused: no note shown and ${REFUSE_PROBE} was never written (the reviewer is offered no tools)`);

  await openSettings("agentBehavior");
  await page.getByTestId("settings-second-look-switch").scrollIntoViewIfNeeded();
  await page.getByTestId("settings-second-look-switch").click();
  await waitFor(async () => JSON.parse(await readFile(secondLookFile, "utf8").catch(() => "{}")).enabled?.[workspace] === undefined, "Second look saved off");
  await closeSettings();
  const reviewsBeforeOff = secondLookRequests().length;
  await runTask("OFF-TASK: raise the timeout", "Changed the timeout.", { newTask: false });
  await delay(8_000);
  assert.equal(secondLookRequests().length, reviewsBeforeOff, "no review with Second look off");
  assert.equal(await page.getByTestId("second-look-note").count(), 0);
  await shot("1644-setting-off-no-review");
  check("1644: Settings → Agent behavior → Second look off (removed from second-look.json); an edit without tests was then not reviewed (0 new reviewer requests) and no note appeared");

  // ---- 1681 ----
  await runTask("SCRATCH-TASK: keep working notes while you plan", "Notes saved in the scratch folder.");
  assert.ok(scratchSeen, "the system prompt named the scratch folder");
  assert.equal(await exists(join(scratchSeen, "notes.md")), true);
  await delay(1_500);
  report.observations.scratchTurnFileSummaries = await page.getByText(/\d+ files? changed/u).count();
  await shot("1681-no-change-summary");
  assert.equal(report.observations.scratchTurnFileSummaries, 0, "a scratch-only turn shows no file-change summary");
  check(`1681: the turn whose only write was ${scratchSeen.replace(homeA, "~")}/notes.md showed no "file changed" summary`);
  const item = page.locator('[data-testid^="task-item-"]').first();
  await item.waitFor();
  const taskTestId = await item.getAttribute("data-testid");
  await item.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete task…" }).click();
  await page.getByTestId("confirm-dialog-confirm").click();
  await waitFor(async () => (await page.locator(`[data-testid="${taskTestId}"]`).count()) === 0, "task removed from the list");
  await waitFor(async () => !(await exists(scratchSeen)), "scratch folder removed", 30_000);
  check(`1681: deleting the scratch task from the task list (${taskTestId}) removed its scratch folder`);

  // ---- 1654: export the skill from profile A ----
  await openSettings("shareSetup");
  const items = page.getByTestId("setup-share-item");
  await waitFor(async () => (await items.count()) >= 1, "shareable items listed");
  report.observations.shareItems = await items.allInnerTexts();
  for (let index = 0; index < (await items.count()); index += 1) {
    if (/release-notes/u.test(await items.nth(index).innerText())) await items.nth(index).getByRole("checkbox").click();
  }
  await page.getByLabel("Setup name").fill("team-setup");
  await app.evaluate(({ dialog }, target) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
  }, exportDir);
  await page.getByTestId("setup-share-preview-button").click();
  await page.getByTestId("setup-share-preview").waitFor({ timeout: 30_000 });
  await page.getByTestId("setup-share-export").click();
  const exported = join(exportDir, "team-setup-setup");
  await waitFor(() => exists(join(exported, "marketplace.json")), "export written");
  check("1654: profile A exported team-setup-setup with the release-notes skill");
  await closeSettings();
  await quitDesktop(app);
  app = undefined;

  // ---- 1654: profile B, Add source dialog, install, use the skill in a turn ----
  // The Full prompt profile: Compact (the loopback default) lists no skills, so a model would only
  // reach a skill the user names with /<skill> (specs/provider-neutral-models.md, "Prompt size").
  const fixtureB = await createAcpHome(fake.port, undefined, { modelProperties: { contextWindow: 200000, promptProfile: "full" } });
  workspace = fixtureB.workspace;
  await writeSettings(fixtureB.home, fixtureB.workspace);
  await launch(fixtureB, "Orvlet v514 B");
  await page.getByTestId("plugin-store-sidebar-open").click();
  await page.getByTestId("plugin-store-root").waitFor();
  await page.getByTestId("plugin-store-create").click();
  await page.getByTestId("plugin-store-add-source-menu-item").click();
  const addDialog = page.getByTestId("plugin-store-add-source-dialog");
  await addDialog.waitFor({ timeout: 20_000 });
  await page.getByTestId("plugin-store-add-source-input").fill(exported);
  await shot("1654-b-add-source-dialog");
  await page.getByTestId("plugin-store-add-source-submit").click();
  await addDialog.waitFor({ state: "detached", timeout: 60_000 });
  check("1654: profile B added the exported folder through the plugin store's Add → Add source dialog");
  await page.getByTestId("plugin-store-root").getByRole("button", { name: "Personal", exact: true }).or(
    page.getByTestId("plugin-store-root").getByRole("tab", { name: "Personal", exact: true }),
  ).first().click().catch(() => {});
  await page.getByPlaceholder("Search plugins").fill("team-setup");
  const install = page.locator("[data-testid='plugin-store-install'][data-plugin-id='team-setup@team-setup-setup']").first();
  await install.waitFor({ timeout: 60_000 });
  await install.click();
  const review = page.getByTestId("plugin-content-review-dialog");
  await review.waitFor({ timeout: 60_000 });
  const accept = page.getByTestId("plugin-content-review-accept");
  if (await accept.isDisabled()) await review.getByRole("checkbox").first().click();
  await waitFor(async () => !(await accept.isDisabled()), "accept enabled");
  await shot("1654-b-content-review");
  await accept.click();
  await review.waitFor({ state: "detached", timeout: 60_000 });
  await page.keyboard.press("Escape");
  check("1654: profile B installed team-setup through the content review dialog");
  await runTask("SKILL-TASK: draft the release notes", "Release notes skill used.");
  report.observations.skillNameOffered = skillNameOffered;
  report.observations.skillToolResult = skillToolResult?.slice(0, 400);
  assert.ok(skillNameOffered, "the turn's request listed the shared skill");
  assert.match(skillToolResult ?? "", /RELEASE-NOTES-SKILL-BODY/u, "the Skill tool returned the shared skill's instructions");
  await shot("1654-b-skill-used");
  check(`1654: a turn in profile B was offered the shared skill as "${skillNameOffered}", called Skill on it and got its instructions back in the tool result`);
  await quitDesktop(app);
  app = undefined;

  assert.deepEqual(report.nonLocalRequests, [], "no renderer request left this Mac");
  check("no renderer request to a non-local host in either profile");
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
  console.log("V514_SECOND_LOOK_SCRATCH_SHARE_PASS");
} catch (error) {
  report.error = error instanceof Error ? error.stack : String(error);
  try {
    await page?.screenshot({ path: join(shots, "failure.png") });
  } catch {}
  console.error(report.error);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  if (app) await app.close().catch(() => {});
  kill();
  await fake.close();
  report.observations.exportListing = await readdir(join(exportDir, "team-setup-setup")).catch(() => null);
  if (receiptPath) await writeFile(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
}
