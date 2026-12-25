// Agent Office in the source desktop app (specs/agent-office.md, specs/model-rooms.md).
//
// A disposable profile with one scripted loopback model (no live model, no credentials):
//   1. A plain turn creates the task; the office opens EMPTY (honest empty state) with a
//      New room… action.
//   2. A second scripted turn starts a background agent that finishes, one that stays running
//      (its next request is held), and a one-agent workflow. The office must seat exactly those
//      real agents with working/done zones; the roster lists them with models; clicking the
//      finished agent in the roster opens its real subagent session tab.
//   3. The List toggle swaps the scene for the roster with the same live state.
//   4. A third scripted turn starts a background agent whose tool call needs approval (left
//      unanswered) and one whose model request is refused (HTTP 400): the office must seat them
//      in the waiting and blocked zones with the real status, next to the earlier agents.
//   4c. Motion off: with a working agent seated, prefers-reduced-motion: reduce emulated through
//      CDP Emulation.setEmulatedMedia, then Orvlet's own Reduce motion = On (Settings, which sets
//      data-reduce-motion="reduce") with the emulation cleared. requestAnimationFrame is wrapped
//      to count calls by caller frame and office canvas draws are counted: no frame is requested,
//      pixels stay the same for ~1 s, and answering the pending approval (a real state change)
//      redraws the static pose without any animation frame. Clearing the preference resumes motion.
//   4d. Hidden tab: selecting another side-pane tab stops the office loop (rAF count flat) while a
//      new background agent starts and finishes; selecting the office again resumes motion and
//      seats that agent from the current state.
//   5. The Tools landing's primary Debate room action opens Rooms with the setup sheet; Add a
//      model goes past the old six-model ceiling (8 participants, Add still enabled).
//   6. That room is created and run against the loopback model, whose room requests are held:
//      back in the task, the office seats the live room's participants (one speaking at a desk,
//      the rest in the lounge) from the Host's room snapshot; clicking a room occupant in the
//      roster switches to Rooms with that room open.
//   7. A narrow window drops the scene for the roster with the same live state.
//
// Theme: ORVLET_OFFICE_THEME=light|dark (default light) sets themePreference in setting.json.
// Screenshots and receipt.json land in ORVLET_TEST_OUT_DIR (default: <home>/evidence).
// Run via the machine lane: lane.sh app <worker> -- node --import tsx tests/fixtures/agent-office-real-app.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { runAgentOfficeMotionSteps } from "./agent-office-motion-steps.mjs";
import { approveOnceIfAsked, desktopAppPath, launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

process.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const THEME = process.env.ORVLET_OFFICE_THEME === "dark" ? "dark" : "light";
const HELLO = "Say hello to the office";
const PROMPT = "Start the office work";
const CHILD_MARKER = "CHILD-TASK-office";
const RUNNING_MARKER = "CHILD-RUNNING-office";
const WORKFLOW_MARKER = "WORKFLOW-ASK-office";
const PROMPT_HARD = "Start the gated office work";
const WAITING_MARKER = "CHILD-WAITING-office";
const FAILING_MARKER = "CHILD-FAILING-office";
const PROMPT_LATE = "Start the late office helper";
const LATE_MARKER = "CHILD-LATE-office";
const ROOM_TITLE = "Office debate";
const ROOM_TOPIC = "ROOM-TOPIC-office: should the office get a second plant?";

let parentRequests = 0;
let runningChildRequests = 0;
let waitingChildRequests = 0;
let failingChildRequests = 0;
let roomRequests = 0;
const model = await startFakeModel([], {
  // Room turns may be sent without tools; hold every room request so the run stays live.
  respondWithoutTools: (body) => {
    if (JSON.stringify(body.messages ?? []).includes("ROOM-TOPIC-office")) {
      roomRequests += 1;
      return { stall: true };
    }
    return undefined;
  },
  respond: (body) => {
    const sent = JSON.stringify(body.messages ?? []);
    if (sent.includes("ROOM-TOPIC-office")) {
      roomRequests += 1;
      return { stall: true };
    }
    if (sent.includes(WAITING_MARKER) && !sent.includes(HELLO)) {
      waitingChildRequests += 1;
      if (waitingChildRequests === 1) {
        return { toolCall: { id: "call_child_write", name: "Write", arguments: { file_path: join(fixture.workspace, "office-notes.txt"), content: "notes\n" } } };
      }
      return { text: ["Wrote the notes."] };
    }
    if (sent.includes(FAILING_MARKER) && !sent.includes(HELLO)) {
      failingChildRequests += 1;
      return { error: { status: 400, body: JSON.stringify({ error: { message: "fixture: request refused" } }) } };
    }
    if (sent.includes(LATE_MARKER) && !sent.includes(HELLO)) return { text: ["Late helper finished."] };
    if (sent.includes(CHILD_MARKER) && !sent.includes(HELLO)) return { text: ["Child finished."] };
    if (sent.includes(WORKFLOW_MARKER) && !sent.includes(HELLO)) return { text: ["Reviewed: all good."] };
    if (sent.includes(RUNNING_MARKER) && !sent.includes(HELLO)) {
      runningChildRequests += 1;
      if (runningChildRequests === 1) {
        return { toolCall: { id: "call_child_read", name: "Read", arguments: { file_path: join(fixture.workspace, "package.json") } } };
      }
      return { stall: true };
    }
    // The parent's next step follows from its own history (which prompt it answers and which tool
    // calls already have results), so extra parent turns never shift the script. A background
    // agent's completion notice arrives as a user-role <system-reminder> ("NOT USER INPUT"), and
    // the runtime may deliver it between the parent's own tool steps, so the script keys on the
    // last genuine user prompt, never on that notice.
    parentRequests += 1;
    const messages = body.messages ?? [];
    const answered = new Set(messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id));
    const isNotice = (m) => m.role === "user" && /\[(?:SYSTEM NOTIFICATION|AUTOMATED (?:TASK|WORKFLOW) EVENT|AUTOMATED AGENT STATUS) - NOT USER INPUT\]/u.test(JSON.stringify(m.content ?? ""));
    const promptIndex = messages.findLastIndex((m) => m.role === "user" && !isNotice(m));
    const lastUser = JSON.stringify(messages[promptIndex]?.content ?? "");
    // Once this prompt's final answer is in the history, a later notice-only turn just acknowledges.
    const answeredWithText = messages.slice(promptIndex + 1).some((m) =>
      m.role === "assistant" && !(m.tool_calls?.length) &&
        (typeof m.content === "string" ? m.content : (m.content ?? []).map((part) => part?.text ?? "").join("")).trim().length > 0,
    );
    if (answeredWithText && isNotice(messages.at(-1))) return { text: ["Noted."] };
    const agentCall = (id, description, prompt) => ({
      toolCall: { id, name: "Agent", arguments: { description, prompt, subagent_type: "general-purpose", run_in_background: true } },
    });
    if (lastUser.includes(PROMPT_LATE)) {
      if (!answered.has("call_agent_late")) return agentCall("call_agent_late", "Late helper", `${LATE_MARKER}: report done.`);
      return { text: ["Late work started."] };
    }
    if (lastUser.includes(PROMPT_HARD)) {
      if (!answered.has("call_agent_waiting")) return agentCall("call_agent_waiting", "Gated writer", `${WAITING_MARKER}: write office-notes.txt.`);
      if (!answered.has("call_agent_failing")) return agentCall("call_agent_failing", "Refused helper", `${FAILING_MARKER}: try once.`);
      return { text: ["Gated work started."] };
    }
    if (lastUser.includes(PROMPT)) {
      if (!answered.has("call_agent")) return agentCall("call_agent", "Helper task", `${CHILD_MARKER}: report done.`);
      if (!answered.has("call_agent_running")) return agentCall("call_agent_running", "Long helper", `${RUNNING_MARKER}: read package.json.`);
      if (!answered.has("call_workflow")) {
        return {
          toolCall: {
            id: "call_workflow",
            name: "CreateWorkflow",
            arguments: {
              name: "Review flow",
              script: [
                'phase("Plan");',
                `const answer = await agent("reader", { system: "You review." }).ask("${WORKFLOW_MARKER}: review the change.");`,
                'phase("Wrap up");',
                "return answer;",
              ].join("\n"),
            },
          },
        };
      }
      return { text: ["Office work started."] };
    }
    if (lastUser.includes(HELLO)) return { text: ["Hello from the empty office."] };
    return { text: ["Noted."] };
  },
});
const fixture = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
const directory = process.env.ORVLET_TEST_OUT_DIR ?? join(fixture.home, "evidence");
await mkdir(directory, { recursive: true });
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
await writeFile(join(fixture.workspace, "package.json"), '{"scripts":{"test":"node --test"}}');
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    computerUseEnabled: false,
    browserUseChromeEnabled: false,
    companionPetEnabled: false,
    voiceInputEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    themePreference: THEME === "dark" ? "orvlet-dark" : "orvlet-light",
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);

const report = {
  directory,
  theme: THEME,
  scope: "Source Electron app on a disposable profile -> real agent over stdio -> scripted loopback model; Agent Office read through the DOM",
  home: fixture.home,
  build: JSON.parse(await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8")),
  checks: [],
  errors: [],
  passed: false,
};
const save = () => writeFile(join(directory, `receipt-${THEME}.json`), JSON.stringify(report, null, 2));
const check = async (name, detail) => {
  report.checks.push(detail === undefined ? { name } : { name, ...detail });
  console.log(`[agent-office-real-app] OK ${name}`);
  await save();
};

let app;
let page;
try {
  ({ app, page } = await launchDesktop(fixture, "Orvlet agent office", { onApp: (started) => { app = started; } }));
  page.on("pageerror", (error) => report.errors.push(error.message));
  const shot = async (name) => {
    await page.screenshot({ path: join(directory, `${name}-${THEME}.png`), timeout: 10_000 });
    // A crop of the pixel scene alone, when it is on screen.
    const scene = page.getByTestId("agent-office-scene").filter({ visible: true }).first();
    if (await scene.isVisible().catch(() => false)) await scene.screenshot({ path: join(directory, `${name}-scene-${THEME}.png`), timeout: 10_000 }).catch(() => {});
  };
  // Wide enough that the side pane gets a scene-width (>340px) share; the default window is
  // ~1024 CSS px, where the office honestly falls back to its roster list.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1600, 1000));

  const openOfficeFromAddMenu = async () => {
    const toggle = page.getByTestId("side-pane-toggle").filter({ visible: true }).first();
    await toggle.waitFor();
    if ((await toggle.getAttribute("aria-label"))?.toLowerCase().includes("expand")) await toggle.click();
    const trigger = page.locator("[data-side-pane-add-tab-trigger]").filter({ visible: true }).first();
    if (!(await trigger.isVisible().catch(() => false))) {
      // The empty side pane shows the Tools landing: Agent Office is a primary action there.
      await page.locator('[data-side-pane-open-tab-item="agent-office"]').first().click();
    } else {
      await trigger.click();
      await page.locator('[data-side-pane-add-item="agent-office"]').click();
    }
    const pane = page.getByTestId("agent-office-pane").filter({ visible: true });
    await pane.waitFor({ timeout: 20_000 });
    return pane;
  };

  // 1. A plain turn, then the honest empty office.
  const composer = page.getByTestId("v4-composer-input").filter({ visible: true }).first();
  await composer.fill(HELLO);
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").filter({ visible: true }).first().click();
  await page.getByText("Hello from the empty office.", { exact: true }).waitFor({ timeout: 60_000 });
  let pane = await openOfficeFromAddMenu();
  await pane.getByTestId("agent-office-empty").waitFor({ timeout: 20_000 });
  assert.equal(await pane.locator('[data-testid="agent-office-occupant"]').count(), 0, "no demo occupants");
  assert.ok(await pane.getByTestId("agent-office-new-room").isVisible(), "the empty state offers New room");
  await shot("01-empty");
  await check("The office opens empty for a task with no agents and offers the real New room path");

  // 2. The scripted work turn: a finished agent, a running agent, a workflow agent.
  await composer.fill(PROMPT);
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").filter({ visible: true }).first().click();
  await waitFor(async () => {
    await approveOnceIfAsked(page).catch(() => false);
    return (await page.getByText("Office work started.", { exact: true }).count()) > 0;
  }, "the task's final message", 120_000);
  pane = page.getByTestId("agent-office-pane").filter({ visible: true });
  const occupants = () =>
    pane.evaluate((root) =>
      [...root.querySelectorAll('[data-testid="agent-office-occupant"]')].map((node) => ({
        key: node.getAttribute("data-occupant-key"),
        zone: node.getAttribute("data-zone"),
        station: node.getAttribute("data-station"),
        label: node.getAttribute("aria-label") ?? "",
      })),
    );
  const seated = await waitFor(async () => {
    const list = await occupants();
    const working = list.filter((o) => o.zone === "working");
    const done = list.filter((o) => o.zone === "done");
    return list.length >= 3 && working.length >= 1 && done.length >= 1 ? list : false;
  }, "the office to seat the running agent, the finished agent and the workflow agent", 90_000);
  const rosterText = await pane.getByTestId("agent-office-roster").innerText();
  assert.match(rosterText, /Long helper/u, "the roster names the running agent");
  assert.match(rosterText, /Helper task/u, "the roster names the finished agent");
  assert.equal(runningChildRequests, 2, "the long helper's next request is held (still really running)");
  await page.waitForTimeout(4_000); // let walks from the door (6 tiles/s) settle for the screenshot
  await shot("02-office");
  await check("The office seats exactly the real agents with working/done zones; the roster matches", { seated });

  // 3. Click-through: the finished agent's roster row opens its real session tab.
  await pane.getByTestId("agent-office-roster").getByRole("button").filter({ hasText: "Helper task" }).first().click();
  await waitFor(
    async () => (await page.locator("[data-side-pane-tab-id][data-active]").count()) > 0 &&
      !(await pane.isVisible().catch(() => false)),
    "the subagent session tab to replace the office as the shown tab",
    30_000,
  );
  await shot("03-click-through");
  await check("Clicking the finished agent opens its real subagent session tab");

  // Back to the office tab, then the List toggle keeps the same live state without the scene.
  await page.locator("[data-side-pane-tab-id]").filter({ hasText: "Agent Office" }).first().click();
  pane = page.getByTestId("agent-office-pane").filter({ visible: true });
  await pane.waitFor({ timeout: 20_000 });
  await pane.getByRole("button", { name: "List" }).click();
  await waitFor(async () => (await pane.locator('[data-testid="agent-office-scene"]').count()) === 0, "the scene to be replaced by the list", 10_000);
  assert.ok((await pane.getByTestId("agent-office-roster").innerText()).includes("Long helper"), "the list keeps the live roster");
  await shot("04-list");
  await check("The List toggle shows the same live roster without the scene");

  // 4. Waiting and blocked poses from real runtime state: an unanswered approval and a refused
  //    model request. The approval is deliberately left pending (no approveOnceIfAsked here).
  await pane.getByRole("button", { name: "Office" }).click();
  await pane.getByTestId("agent-office-scene").waitFor({ timeout: 10_000 });
  await composer.fill(PROMPT_HARD);
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").filter({ visible: true }).first().click();
  await page.getByText("Gated work started.", { exact: true }).waitFor({ timeout: 120_000 });
  const gated = await waitFor(async () => {
    const list = await occupants();
    const waiting = list.filter((o) => o.zone === "waiting");
    const blocked = list.filter((o) => o.zone === "blocked");
    return waiting.length >= 1 && blocked.length >= 1 ? list : false;
  }, "the office to seat the approval-gated agent (waiting) and the refused agent (blocked)", 90_000);
  const gatedRoster = await pane.getByTestId("agent-office-roster").innerText();
  assert.match(gatedRoster, /Gated writer/u, "the roster names the waiting agent");
  assert.match(gatedRoster, /Refused helper/u, "the roster names the blocked agent");
  assert.ok(gated.filter((o) => o.zone === "waiting").every((o) => o.station === "bench"), "agents waiting for the user sit on the approvals bench");
  assert.ok(gated.filter((o) => o.zone === "done").every((o) => o.station === "board"), "finished agents stand at the quest board");
  assert.ok(await page.getByTestId("permission-panel").count() >= 1, "the waiting agent's approval is really pending in the chat");
  assert.equal(waitingChildRequests, 1, "the gated agent has not continued past its approval");
  assert.ok(failingChildRequests >= 1, "the refused agent's model request was really refused");
  const zoneCounts = Object.fromEntries(["working", "waiting", "blocked", "idle", "done"].map((zone) => [zone, gated.filter((o) => o.zone === zone).length]));
  const header = await pane.innerText().then((text) => text.split("\n").find((line) => /working/u.test(line)) ?? "");
  await page.waitForTimeout(4_000);
  await shot("04b-waiting-blocked");
  await check("A pending approval seats its agent in the waiting zone and a refused model request seats its agent in the blocked zone", {
    seated: gated,
    zoneCounts,
    header,
    waitingChildRequests,
    failingChildRequests,
  });

  // 4c/4d. Reduced motion and the hidden-tab pause (tests/fixtures/agent-office-motion-steps.mjs).
  pane = await runAgentOfficeMotionSteps({
    page,
    home: fixture.home,
    occupants,
    composer,
    shot,
    check,
    gated,
    waitingChildRequests: () => waitingChildRequests,
    PROMPT_LATE,
  });

  // 5. Debate room from the Tools landing; Add a model passes the old six-model ceiling.
  const trigger = page.locator("[data-side-pane-add-tab-trigger]").filter({ visible: true }).first();
  await trigger.click();
  await page.locator('[data-side-pane-add-item="tools"]').click();
  await page.locator('[data-side-pane-open-tab-item="debate-room"]').first().click();
  const dialog = page.getByTestId("room-setup-dialog");
  await dialog.waitFor({ timeout: 30_000 });
  const addButton = dialog.getByTestId("room-add-participant");
  for (let index = 0; index < 6; index += 1) await addButton.click();
  // The Debate room action opens the debate preset (Pro, Con, Judge; specs/model-rooms.md), so
  // read every participant's name field rather than assuming "Model A…" defaults.
  const nameInputs = await dialog.locator('input[data-testid^="room-participant-name-"]').evaluateAll((inputs) =>
    inputs.map((input) => input.value),
  );
  const participantCountLabel = (await dialog.getByTestId("room-participant-count").innerText()).trim();
  assert.ok(nameInputs.length >= 8, `expected at least 8 participants, saw names ${JSON.stringify(nameInputs)} (${participantCountLabel})`);
  const firstParticipant = nameInputs[0];
  assert.ok(await addButton.isEnabled(), "Add a model is still enabled past six");
  await shot("05-debate-setup");
  await check("Debate room from chat opens the setup sheet; participants go past six", { nameInputs, participantCountLabel });

  // 6. Create and run that room; its model requests are held, so the run stays live.
  await dialog.getByTestId("room-title").fill(ROOM_TITLE);
  await dialog.getByTestId("room-topic").fill(ROOM_TOPIC);
  await dialog.getByTestId("room-setup-save").click();
  const detail = page.getByTestId("room-detail");
  await detail.waitFor({ timeout: 30_000 });
  const participantCount = await detail.getByTestId("room-participant-card").count();
  await detail.getByTestId("room-run").click();
  await waitFor(async () => roomRequests >= 1, "the room's first held model request", 60_000);
  await shot("06a-room-running");
  // Back to the task: its title is the loopback model's fixture title in the sidebar.
  await openFixtureTask(page);
  // Wait for the task's side pane tab strip (a pending approval would replace the composer).
  await page.locator("[data-side-pane-tab-id]").filter({ hasText: "Agent Office" }).first().waitFor({ timeout: 30_000 });
  const officeTab = page.locator("[data-side-pane-tab-id]").filter({ hasText: "Agent Office" }).first();
  if (await officeTab.isVisible().catch(() => false)) await officeTab.click();
  pane = page.getByTestId("agent-office-pane").filter({ visible: true });
  await pane.waitFor({ timeout: 20_000 });
  const roomSeated = await waitFor(async () => {
    const list = (await occupants()).filter((o) => o.key?.startsWith("room:"));
    return list.length >= 2 && list.some((o) => o.zone === "working") ? list : false;
  }, "the office to seat the live room's participants", 60_000);
  const roomRoster = await pane.getByTestId("agent-office-roster").innerText();
  assert.ok(roomRoster.includes(firstParticipant), `the roster lists the room's participants by name (${firstParticipant})`);
  // Idle (row 1600): the room's participants that are not speaking have no active turn. They sit at the
  // roundtable in the idle zone, the roster labels them "Idle", and the idle pose is the "Zzz" emote.
  const idleSeated = roomSeated.filter((o) => o.zone === "idle");
  assert.ok(idleSeated.length >= participantCount - 1, `every participant without a turn is idle (${idleSeated.length} of ${participantCount})`);
  assert.ok(idleSeated.every((o) => o.station === "roundtable"), "idle room participants sit at the roundtable");
  const idleRows = pane.getByTestId("agent-office-roster").getByRole("button").filter({ has: page.locator('[data-zone="idle"]') });
  assert.ok((await idleRows.count()) >= participantCount - 1, "the roster shows the idle participants");
  assert.equal((await idleRows.first().locator('[data-zone="idle"]').innerText()).trim(), "Idle", "the roster labels the idle zone");
  assert.equal(await pane.getByTestId("agent-office-roster").locator('[data-zone="working"]').count() >= 1, true, "the speaking participant stays in the working zone beside them");
  await page.waitForTimeout(4_000);
  await shot("06b-room-occupants");
  await check("A live room run seats its participants in the task's office from the Host room snapshot", {
    participantCount,
    roomOccupants: roomSeated,
    roomRequests,
  });
  await check("Idle participants (no active turn) sit in the idle zone at the roundtable and the roster labels them Idle", {
    idleCount: idleSeated.length,
    idleLabels: idleSeated.map((o) => o.label),
    emote: "Zzz (agentOfficeEmote(idle), agentOfficeModel.test.ts)",
  });
  await pane.getByTestId("agent-office-roster").getByRole("button").filter({ hasText: firstParticipant }).first().click();
  const reopened = page.getByTestId("room-detail");
  await reopened.waitFor({ timeout: 30_000 });
  assert.equal((await reopened.getByTestId("room-title-heading").innerText()).trim(), ROOM_TITLE, "the click opens the occupant's real room");
  await shot("06c-room-click-through");
  await check("Clicking a room occupant opens Rooms with that room");

  // 7. Narrow window: the scene gives way to the roster with the same live state.
  await openFixtureTask(page);
  await page.locator("[data-side-pane-tab-id]").filter({ hasText: "Agent Office" }).first().waitFor({ timeout: 30_000 });
  // A window this narrow closes the side pane once the resize settles (specs/side-pane-layout.md,
  // "Narrow windows"); the user opens it again by hand, and a pane the user toggled is never
  // changed by resizing. Wait past the 300 ms resize idle and the closing transition first.
  // When hiding the sidebar alone gives the conversation its 480 px, the rule keeps the pane at its
  // share instead, which can still be scene-wide; the window is then narrowed once more so the rule
  // closes the pane. Every attempt's layout is recorded in the receipt.
  const layoutAttempts = [];
  let autoClosed = false;
  for (const width of [820, 720]) {
    await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setSize(size, 900), width);
    await page.waitForTimeout(1_500);
    const narrowToggle = page.getByTestId("side-pane-toggle").filter({ visible: true }).first();
    const closed = (await narrowToggle.getAttribute("aria-label").catch(() => ""))?.toLowerCase().includes("expand") ?? false;
    autoClosed = autoClosed || closed;
    if (closed) await narrowToggle.click();
    pane = page.getByTestId("agent-office-pane").filter({ visible: true });
    await pane.waitFor({ timeout: 20_000 });
    await page.waitForTimeout(1_000); // the opening transition
    const paneWidth = await pane.evaluate((el) => Math.round(el.getBoundingClientRect().width));
    layoutAttempts.push({ windowWidth: width, autoClosed: closed, paneWidth, viewport: await page.evaluate(() => window.innerWidth) });
    if (paneWidth < 340) break;
  }
  const paneEdge = () => pane.evaluate((el) => ({ right: Math.round(el.getBoundingClientRect().right), viewport: window.innerWidth }));
  const narrow = await waitFor(async () => {
    const scene = await pane.locator('[data-testid="agent-office-scene"]').count();
    const roster = await pane.getByTestId("agent-office-roster").innerText().catch(() => "");
    return scene === 0 && roster.includes("Gated writer") && roster.includes(firstParticipant) ? { scene, width: await pane.evaluate((el) => Math.round(el.getBoundingClientRect().width)) } : false;
  }, "the narrow office to fall back to the roster", 20_000);
  const edge = await paneEdge();
  assert.ok(narrow.width < 340, `the narrow pane is below the scene width (${narrow.width}px)`);
  assert.ok(edge.right <= edge.viewport + 1, `the narrow pane fits in the window (${JSON.stringify(edge)})`);
  await page.waitForTimeout(1_000);
  await shot("07-narrow");
  await check("A narrow pane shows the roster alone with the same live occupants", { ...narrow, autoClosed, edge, layoutAttempts });

  assert.deepEqual(report.errors, [], "no page errors");
  assert.equal(await quitDesktop(app), 0);
  app = undefined;
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(directory, `failure-${THEME}.png`), timeout: 5_000 }).catch(() => {});
    await writeFile(join(directory, `failure-ui-${THEME}.txt`), await page.locator("body").innerText({ timeout: 3_000 }).catch(() => ""));
  }
} finally {
  if (app) {
    await quitDesktop(app).catch(() => {});
    try {
      const child = app.process();
      if (child && child.exitCode === null) child.kill("SIGKILL");
    } catch {
      // The Playwright connection is already gone; nothing left to stop from here.
    }
  }
  await model.close().catch(() => {});
  await save();
  console.log(JSON.stringify({ passed: report.passed, theme: THEME, directory, checks: report.checks.length, failure: report.failure?.split("\n")[0] }));
  if (!process.env.ORVLET_TEST_OUT_DIR) await fixture.cleanup().catch(() => {});
}
if (!report.passed) process.exitCode = 1;

// The sidebar groups tasks by status and may keep the group collapsed ("Working 1"); expand it when the title is hidden.
async function openFixtureTask(page) {
  const title = page.getByText("Fixture title", { exact: true }).filter({ visible: true }).first();
  if (!(await title.isVisible().catch(() => false))) {
    const group = page.getByText(/^(Working|Needs input|Waiting)\s*\d*$/u).filter({ visible: true }).first();
    if (await group.count()) await group.click();
  }
  await title.click();
}
