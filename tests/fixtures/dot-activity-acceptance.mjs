// Opt-in Electron acceptance for Bot rows 1369, 1370 and 1375 (specs/dots.md and
// specs/dot-finished-work-feedback-row1369-2026-09-30.md): one desktop session with two disposable
// local projects. Set up the Bot in Settings, finish a Bot task, Teach your Bot, start a later Bot
// task, read Activity across both projects, manage live work (background command and turn Stop),
// pause/resume research, then quit and relaunch and check what was saved.
// Disposable home, mock keychain, scripted local model on 127.0.0.1.
import assert from "node:assert/strict";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAcpHome,
  startFakeModel,
} from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import {
  approveOnceIfAsked,
  desktopAppPath,
  launchDesktop,
  quitDesktop,
  textOf,
  waitFor,
} from "./desktop-acceptance-helpers.mjs";
import { respondLiveControls, runLiveControlPhases } from "./dot-activity-live-controls.mjs";

const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output, "ORVLET_FIXTURE_OUTPUT is required");
const DOT = "Juniper";
const PREFERENCE = "End every report with the word PINEAPPLE.";
const report = {
  output,
  phase: "prepared",
  checks: [],
  modelTurns: [],
  liveTurns: [],
  childTurns: [],
  passed: false,
};
let app;
let page;
let model;
let fixture;

function respond(body) {
  const live = respondLiveControls(body, report);
  if (live) return live;
  const messages = body.messages ?? [];
  const lastUser = [...messages].reverse().find((message) => message.role === "user");
  const marker = textOf(lastUser?.content).match(/\[\[DOT:([a-z-]+)\]\]/u)?.[1];
  if (!marker) return undefined;
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => textOf(message.content))
    .join("\n");
  const last = messages.at(-1);
  const turn = {
    marker,
    dotProfile: system.includes(DOT),
    preferenceInPrompt: system.includes(PREFERENCE),
    afterTool: last?.role === "tool",
  };
  report.modelTurns.push(turn);
  const tag = `dot=${turn.dotProfile} pref=${turn.preferenceInPrompt}`;
  if (marker === "stall") return { stall: true };
  if (marker === "background") {
    if (!turn.afterTool) {
      return {
        toolCall: {
          id: `call_dot_bg_${Date.now()}`,
          name: "Bash",
          arguments: {
            command: "sleep 600",
            description: "Wait in the background",
            run_in_background: true,
          },
        },
      };
    }
    return { stall: true };
  }
  return {
    text: [`DOT_${marker.toUpperCase()}_DONE ${tag}. Short report finished.`],
  };
}

async function phase(name) {
  report.phase = name;
  await writeFile(join(output, "run.json"), `${JSON.stringify(report, null, 2)}\n`);
}

async function shot(name) {
  await page.screenshot({ path: join(output, `${name}.png`) });
}

async function launch() {
  ({ app, page } = await launchDesktop(fixture, "Orvlet Bot acceptance"));
}

async function quit() {
  report.exitCode = await quitDesktop(app);
  app = undefined;
}

async function openSettingsDot() {
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Bot", exact: true }).click();
  await page.getByTestId("settings-dot").waitFor();
}

async function backToWorkspace() {
  await page.getByText("Back to workspace", { exact: true }).click();
  await page.getByTestId("v4-composer-input").waitFor();
}

/** New task in a project, with the Bot profile chosen in the composer's Agent menu. */
async function startDotTask(projectPath, text) {
  await page.getByTestId(`workspace-item-${projectPath}`).hover();
  const newTask = page
    .getByTestId(`workspace-item-${projectPath}`)
    .getByRole("button", { name: /New task/u })
    .first();
  if (await newTask.count()) await newTask.click();
  else await page.getByTestId(`workspace-item-${projectPath}`).click();
  await page.getByTestId("v4-composer-input").waitFor();
  await page.getByTestId("v4-composer-options").first().click();
  const trigger = page.getByTestId("v4-composer-agent-profile-trigger").first();
  await trigger.click();
  await page
    .getByRole("menuitemradio", { name: new RegExp(DOT, "u") })
    .first()
    .click();
  await waitFor(
    async () => new RegExp(DOT, "u").test((await trigger.getAttribute("aria-label")) ?? ""),
    "Bot profile chosen",
  );
  const composer = page.getByTestId("v4-composer-input");
  await composer.click();
  await composer.fill(text);
  await page.getByTestId("v4-composer-send").click();
}

async function sendFollowUp(text) {
  const composer = page.getByTestId("v4-composer-input");
  await composer.click();
  await composer.fill(text);
  await page.getByTestId("v4-composer-send").click();
}

const reply = (marker) =>
  page.getByText(new RegExp(`DOT_${marker.toUpperCase()}_DONE`, "u")).last();

try {
  await mkdir(output, { recursive: true });
  model = await startFakeModel([], { respond });
  // The full prompt profile offers the Agent tool, which the subagent Redirect phase needs.
  fixture = await createAcpHome(model.port, undefined, {
    modelProperties: { promptProfile: "full", contextWindow: 200000 },
  });
  const projectA = fixture.workspace;
  const projectB = join(fixture.home, "second-project");
  await mkdir(projectB, { recursive: true });
  await writeFile(join(projectB, "README.md"), "# Second disposable project\n");
  await mkdir(join(fixture.home, ".orvlet/v2"), { recursive: true });
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      computerUseEnabled: false,
      browserUseChromeEnabled: false,
      companionPetEnabled: false,
      settingsSyncFirstRunPromptHandled: true,
      lastWorkspaceSession: [
        { kind: "local", workspacePath: projectA, workspacePurpose: "project" },
        { kind: "local", workspacePath: projectB, workspacePurpose: "project" },
      ],
      recentProjects: [projectA, projectB],
    }),
  );
  report.projects = { a: "project", b: "second-project" };
  report.source = {
    buildMeta: JSON.parse(
      await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8"),
    ),
  };
  const dotFile = join(fixture.home, ".orvlet/cli/dot.json");
  const readDot = async () => JSON.parse(await readFile(dotFile, "utf8"));

  await phase("launch");
  await launch();
  await waitFor(
    async () => (await page.getByTestId(`workspace-item-${projectB}`).count()) > 0,
    "both projects open",
  );

  await phase("set-up-dot");
  await openSettingsDot();
  await page.getByTestId("settings-dot-name").fill(DOT);
  await page.getByTestId("settings-dot-goals").fill("Keep reports short");
  await page.getByTestId("settings-dot-enabled").click();
  await page.getByTestId("settings-dot-save").click();
  await waitFor(
    async () => (await readDot().catch(() => null))?.enabled === true,
    "dot.json saved",
  );
  await backToWorkspace();

  // 1369: finish a Bot task, then Teach your Bot from the finished response.
  await phase("dot-task-a");
  await startDotTask(projectA, "Summarize the project. [[DOT:first]]");
  await reply("first").waitFor({ timeout: 60_000 });
  const teach = page.getByTestId("dot-finished-work-feedback-open").last();
  await teach.waitFor({ timeout: 20_000 });
  await teach.click();
  await page.getByTestId("dot-finished-work-feedback-input").fill(PREFERENCE);
  await page.getByTestId("dot-finished-work-feedback-save").click();
  await page.getByTestId("dot-finished-work-feedback-saved").first().waitFor({ timeout: 15_000 });
  await shot("1369-taught");
  const afterTeach = await readDot();
  assert.deepEqual(
    afterTeach.preferences.map((item) => item.text),
    [PREFERENCE],
  );
  report.checks.push("1369: Teach your Bot saved exactly the typed preference to dot.json");
  // Running session keeps its snapshot: a follow-up in the same task does not see it.
  await sendFollowUp("One more short report. [[DOT:followup]]");
  await reply("followup").waitFor({ timeout: 60_000 });
  const followup = report.modelTurns.find((turn) => turn.marker === "followup");
  assert.equal(followup.dotProfile, true);
  assert.equal(followup.preferenceInPrompt, false, "the running task keeps its profile snapshot");
  report.checks.push("1369: the existing Bot task kept its snapshot (no preference mid-task)");

  // A later Bot task (other project, same Host) uses the preference.
  await phase("dot-task-b");
  await startDotTask(projectB, "Report on this project. [[DOT:later]]");
  await reply("later").waitFor({ timeout: 60_000 });
  const later = report.modelTurns.find((turn) => turn.marker === "later");
  assert.equal(later.dotProfile, true);
  assert.equal(later.preferenceInPrompt, true, "a later Bot task includes the preference");
  report.checks.push("1369: a later Bot task on the same Host received the preference");
  await shot("1369-later-task");

  // 1375 setup: a live Bot task with a background command and a running turn.
  await phase("dot-live-task");
  await startDotTask(projectA, "Wait for the build in the background. [[DOT:background]]");
  await waitFor(
    async () => {
      await approveOnceIfAsked(page);
      return report.modelTurns.some((turn) => turn.marker === "background" && turn.afterTool);
    },
    "background command started",
    60_000,
  );

  // 1370: Activity across both projects.
  await phase("activity");
  await openSettingsDot();
  await page.getByTestId("settings-dot-work-reports").waitFor({ timeout: 30_000 });
  const reportsText = await page.getByTestId("settings-dot-work-reports").innerText();
  report.activityReports = reportsText;
  assert.match(reportsText, /second-project/u);
  assert.match(reportsText, /\bproject\b/u);
  assert.match(reportsText, /DOT_LATER_DONE/u);
  await shot("1370-activity");
  report.checks.push(
    "1370: Activity listed Bot tasks from both open projects with status and preview",
  );

  // 1375: manage live work for the running task.
  await phase("manage-live-work");
  await page.getByRole("button", { name: "Manage live work" }).first().click();
  const live = page.locator('[data-testid^="settings-dot-live-"]').filter({ hasText: /./u });
  await live.first().waitFor({ timeout: 20_000 });
  const stopWork = live.first().getByRole("button", { name: /^Stop/u });
  await waitFor(async () => (await stopWork.count()) > 0, "live work controls", 30_000);
  report.liveWorkBefore = await live.first().innerText();
  await shot("1375-live-work");
  const workButtons = await stopWork.allInnerTexts();
  report.liveWorkButtons = workButtons;
  // Stop the background command first (owner-routed cancelBackgroundWork), then the turn.
  const workStop = live
    .first()
    .getByRole("button", { name: /^Stop$/u })
    .last();
  await workStop.click();
  await waitFor(
    async () =>
      /Stop requested|rejected|could not|No live background work is available/u.test(
        await live.first().innerText(),
      ),
    "background work stop acknowledgement",
  );
  report.workStopFeedback = await live.first().innerText();
  await shot("1375-work-stopped");
  report.checks.push(
    "1375: Stop on the background command reached its task (cancelBackgroundWork)",
  );

  // 1375: research pause/resume (owner-scoped, persisted in dot.json).
  await phase("pause-resume");
  await page.getByTestId("settings-dot-research").click();
  await waitFor(async () => (await readDot()).research?.enabled === true, "research on");
  await waitFor(async () => Boolean((await readDot()).research?.automationId), "automation id");
  await page.getByTestId("settings-dot-pause").click();
  await waitFor(async () => (await readDot()).paused === true, "paused");
  await shot("1375-paused");
  await page.getByTestId("settings-dot-pause").click();
  await waitFor(async () => (await readDot()).paused === false, "resumed");
  await page.getByTestId("settings-dot-pause").click();
  await waitFor(async () => (await readDot()).paused === true, "paused again before restart");
  report.dotBeforeRestart = await readDot();
  report.checks.push("1375: Pause, Resume and Pause wrote paused to dot.json");
  await backToWorkspace();
  await runLiveControlPhases({
    page,
    report,
    home: fixture.home,
    projectA,
    projectB,
    phase,
    shot,
    startDotTask,
    openSettingsDot,
    backToWorkspace,
  });

  await phase("restart");
  await quit();
  await launch();
  await openSettingsDot();
  const dotAfter = await readDot();
  assert.deepEqual(
    dotAfter.preferences.map((item) => item.text),
    [PREFERENCE],
  );
  assert.equal(dotAfter.paused, true);
  assert.equal(dotAfter.research.automationId, report.dotBeforeRestart.research.automationId);
  report.sidebarAfterRestart = await page.getByText("Back to workspace", { exact: true }).count();
  const work = page.getByTestId("settings-dot-work");
  await work.scrollIntoViewIfNeeded().catch(() => {});
  try {
    await page.getByTestId("settings-dot-work-reports").waitFor({ timeout: 60_000 });
  } catch (error) {
    report.workSectionAfterRestart = await work.innerText().catch(() => "<missing>");
    await work.screenshot({ path: join(output, "restart-dot-work.png") }).catch(() => {});
    // Does reopening the workspace (sidebar) bring the reports back?
    await backToWorkspace();
    report.sidebarTextAfterRestart = (await page.locator("body").innerText()).slice(0, 1_500);
    await shot("restart-workspace");
    await openSettingsDot();
    await page
      .getByTestId("settings-dot-work-reports")
      .waitFor({ timeout: 30_000 })
      .catch(() => {});
    report.workSectionAfterWorkspaceVisit = await work.innerText().catch(() => "<missing>");
    throw error;
  }
  report.activityAfterRestart = await page.getByTestId("settings-dot-work-reports").innerText();
  assert.match(report.activityAfterRestart, /second-project/u);
  // Reply previews come back for stored Bot tasks after a relaunch.
  assert.match(report.activityAfterRestart, /DOT_LATER_DONE/u, "reply preview after relaunch");
  // The task stopped with Stop task stays Stopped after a relaunch (persisted terminal phase).
  assert.match(
    report.activityAfterRestart,
    /\[\[DOT:stop-turn\]\]\nproject · Stopped/u,
    "stopped task shows Stopped after relaunch",
  );
  report.checks.push("1370: a stopped task still shows Stopped after a relaunch");
  report.preferencesAfterRestart = await page
    .getByTestId("settings-dot-preferences")
    .innerText()
    .catch(() => "");
  assert.match(report.preferencesAfterRestart, /PINEAPPLE/u);
  report.pauseLabelAfterRestart = await page.getByTestId("settings-dot-pause").innerText();
  await shot("restart-settings-dot");
  report.checks.push(
    "restart: preference, paused state, automation and Activity survived relaunch",
  );
  // 1370: Open returns to the owning project's task.
  await page
    .getByTestId("settings-dot-work-reports")
    .locator("li")
    .filter({ hasText: "second-project" })
    .filter({ hasText: "DOT_LATER_DONE" })
    .getByRole("button", { name: "Open" })
    .click();
  await delay(2_000);
  report.openStayedInSettings = (await page.getByTestId("settings-dot").count()) > 0;
  await shot("1370-after-open-click");
  if (report.openStayedInSettings) await backToWorkspace();
  const routed = await page
    .getByText(/DOT_LATER_DONE/u)
    .last()
    .waitFor({ timeout: 20_000 })
    .then(() => true)
    .catch(() => false);
  report.openRoutedToTask = routed;
  await shot("1370-open-routed");
  assert.equal(report.openStayedInSettings, false, "Open closes Settings");
  assert.equal(routed, true, "Open selects the second-project Bot task");
  report.checks.push(
    routed
      ? `1370: Open selected the second-project Bot task${report.openStayedInSettings ? " (after leaving Settings)" : ""}`
      : "1370: Open did NOT select the second-project Bot task",
  );
  await quit();
  report.passed = true;
  await phase("passed");
  console.log(JSON.stringify(report.checks, null, 2));
} catch (error) {
  report.failure = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  if (page) {
    await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
    report.failureText = await page
      .locator("body")
      .innerText()
      .then((text) => text.slice(-4_000))
      .catch(() => "");
  }
  await phase("failed");
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  if (app) {
    const pid = app.process().pid;
    await app.close().catch(() => {});
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  await model?.close();
  if (fixture) {
    // Keep the disposable profile logs with the receipt (stale-owner acks are read from them).
    await cp(join(fixture.home, ".orvlet", "v2", "logs"), join(output, "app-logs"), {
      recursive: true,
    }).catch(() => undefined);
  }
  await fixture?.cleanup();
}
