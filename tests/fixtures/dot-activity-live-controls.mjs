// Row 1375 phases of tests/fixtures/dot-activity-acceptance.mjs (specs/dots.md, Activity): Stop task
// on a turn that is still running, subagent Redirect, the stale-owner defense when the owning
// runtime goes away under an open "Manage live work" row, and lease cleanup when the row closes.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { textOf, waitFor } from "./desktop-acceptance-helpers.mjs";

const run = promisify(execFile);
const CHILD = "[[CHILD:redirect]]";
const REDIRECT = "[[REDIRECT]] Stop polling and summarize instead.";

/** Scripted turns for the live-control phases; undefined leaves the request to the main fixture. */
export function respondLiveControls(body, report) {
  const messages = body.messages ?? [];
  // The child's task prompt is one of its user messages (the runtime may add context before it);
  // the parent only carries the marker inside its tool-call arguments, never in user content.
  const isChild = messages.some(
    (message) => message.role === "user" && textOf(message.content).includes(CHILD),
  );
  if (isChild) {
    const redirected = messages.some((message) => textOf(message.content).includes("[[REDIRECT]]"));
    report.childTurns.push({ redirected, at: Date.now() });
    if (redirected) return { text: ["CHILD_REDIRECTED: summarized instead of polling."] };
    return {
      toolCall: {
        id: `call_child_${Date.now()}`,
        name: "Bash",
        arguments: { command: "sleep 2", description: "Poll the build" },
      },
    };
  }
  const lastUser = [...messages].reverse().find((message) => message.role === "user");
  const marker = textOf(lastUser?.content).match(/\[\[DOT:(stop-turn|subagent|stale)\]\]/u)?.[1];
  if (!marker) return undefined;
  const afterTool = messages.at(-1)?.role === "tool";
  report.liveTurns.push({ marker, afterTool, at: Date.now() });
  if (marker !== "subagent") return { stall: true };
  if (afterTool) {
    report.agentToolResult = textOf(messages.at(-1)?.content).slice(0, 600);
    return { text: ["DOT_SUBAGENT_DONE: the subagent reported back."] };
  }
  const agentTool = (body.tools ?? []).find((tool) => tool.function?.name === "Agent");
  const types = agentTool?.function?.parameters?.properties?.subagent_type?.enum;
  report.agentToolSchema = JSON.stringify(agentTool?.function?.parameters ?? null).slice(0, 1_500);
  report.offeredTools = (body.tools ?? []).map((tool) => tool.function?.name);
  return {
    toolCall: {
      id: `call_dot_agent_${Date.now()}`,
      name: "Agent",
      arguments: {
        description: "Poll the build",
        prompt: `Poll the build until told otherwise. ${CHILD}`,
        subagent_type: Array.isArray(types) && types.length ? types[0] : "general-purpose",
      },
    },
  };
}

async function approve(page, preferAlways) {
  const panel = page.getByTestId("permission-panel");
  const always = panel.locator('[data-permission-option-kind="allowAlways"]');
  const once = panel.locator('[data-permission-option-kind="allowOnce"]');
  const option = preferAlways && (await always.count()) ? always : once;
  if (!(await option.count())) return false;
  await option.first().focus();
  await option.first().press("Enter");
  return true;
}

/** The live row of one task. A task keeps its prompt as its title while its first turn runs. */
function liveRow(page, title) {
  return page
    .getByTestId("settings-dot-live-work")
    .locator(":scope > ul > li")
    .filter({ hasText: title })
    .first();
}

async function expandLive(page, title) {
  const row = liveRow(page, title);
  await row.waitFor({ timeout: 30_000 });
  await row.getByRole("button", { name: "Manage live work" }).click();
  return row;
}

async function reportStatus(page, title) {
  const text = await page.getByTestId("settings-dot-work-reports").innerText();
  const line = text.split("\n").findIndex((entry) => entry.includes(title));
  return line >= 0 ? (text.split("\n")[line + 1] ?? "") : "";
}

async function stoppedCount(page) {
  const text = await page.getByTestId("settings-dot-work-reports").innerText();
  return (text.match(/· Stopped ·/gu) ?? []).length;
}

/** Pid of the latest agent process the Host started for a workspace, from the app log. */
async function ownerAgentPid(home, workspacePath) {
  const dir = join(home, ".orvlet", "v2", "logs");
  const files = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".log"));
  const text = (await Promise.all(files.map((name) => readFile(join(dir, name), "utf8")))).join("");
  let pid = null;
  for (const line of text.split("\n")) {
    if (!line.includes("Orvlet agent process started")) continue;
    const json = line.slice(line.indexOf("{", line.indexOf("process started")));
    try {
      const record = JSON.parse(json);
      if (record.workspaceKey === workspacePath && Number.isInteger(record.pid)) pid = record.pid;
    } catch {}
  }
  return pid;
}

async function rendererLeaseLog(home) {
  const dir = join(home, ".orvlet", "v2", "logs");
  const files = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".log"));
  const text = (await Promise.all(files.map((name) => readFile(join(dir, name), "utf8")))).join("");
  return text
    .split("\n")
    .filter((line) => /v4\.session_data\.(acquire|release)/u.test(line))
    .map((line) => line.replace(/^.*?\{/u, "{"));
}

export async function runLiveControlPhases(ctx) {
  const { page, report, projectA, projectB, startDotTask, openSettingsDot, backToWorkspace } = ctx;
  const leaseLogStart = (await rendererLeaseLog(ctx.home)).length;

  // 1. Stop task while the turn is still running.
  await ctx.phase("stop-running-turn");
  const stopTitle = "Hold the turn open. [[DOT:stop-turn]]";
  await startDotTask(projectA, stopTitle);
  await waitFor(() => report.liveTurns.some((t) => t.marker === "stop-turn"), "stalled turn");
  await openSettingsDot();
  const stopRow = await expandLive(page, stopTitle);
  const stopButton = stopRow.getByTestId("settings-dot-stop-task");
  await stopButton.waitFor({ timeout: 30_000 });
  // The live row still says "In progress" right before the click: the turn is running.
  const statusBefore =
    (await stopRow.innerText()).match(/· (In progress|[A-Z][a-z ]+)/u)?.[1] ?? "";
  const stoppedBefore = await stoppedCount(page);
  await ctx.shot("1375-stop-turn-before");
  await stopButton.click();
  report.stopTurn = { clicked: true, statusBefore, stoppedBefore };
  await waitFor(
    async () => (await stoppedCount(page)) > stoppedBefore,
    "a task report changed to Stopped",
    30_000,
  );
  report.stopTurn.stoppedAfter = await stoppedCount(page);
  report.stopTurn.statusAfter = (await reportStatus(page, stopTitle)) || "Stopped";
  // The live list follows the sessions index, which settles shortly after the report row.
  report.stopTurn.leftLiveList = await waitFor(
    async () => !(await liveRow(page, stopTitle).count()),
    "stopped task left the live list",
    20_000,
  ).catch(() => false);
  report.stopTurn.liveListAfter = (
    await page
      .getByTestId("settings-dot-live-work")
      .innerText()
      .catch(() => "")
  ).slice(0, 300);
  report.stopTurn.laterTurns = report.liveTurns.filter((t) => t.marker === "stop-turn").length;
  report.taskStopSeen =
    report.stopTurn.clicked &&
    statusBefore === "In progress" &&
    report.stopTurn.stoppedAfter === stoppedBefore + 1 &&
    report.stopTurn.leftLiveList;
  await ctx.shot("1375-stop-turn-after");
  if (!report.taskStopSeen)
    throw new Error(`Stop task not observed: ${JSON.stringify(report.stopTurn)}`);
  report.checks.push("1375: Stop task on a running turn: In progress -> Stopped, turn ended");

  // 2. Redirect a live subagent.
  await ctx.phase("subagent-redirect");
  await backToWorkspace();
  const subTitle = "Delegate the polling. [[DOT:subagent]]";
  await startDotTask(projectB, subTitle);
  let approvals = 0;
  await waitFor(
    async () => {
      if (await approve(page, true)) approvals += 1;
      return report.childTurns.length >= 2;
    },
    "subagent polling",
    90_000,
  );
  report.subagentApprovals = approvals;
  await openSettingsDot();
  const subRow = await expandLive(page, subTitle);
  await subRow.getByRole("button", { name: "Redirect" }).first().click();
  await subRow.getByRole("textbox").first().fill(REDIRECT);
  await ctx.shot("1375-redirect-compose");
  await subRow.getByRole("button", { name: "Send direction" }).click();
  await waitFor(
    async () => /Direction sent|rejected|could not/u.test(await subRow.innerText()),
    "redirect acknowledgement",
  );
  report.redirectFeedback = (await subRow.innerText()).match(/Direction[^\n]*/u)?.[0] ?? "";
  await waitFor(
    () => report.childTurns.some((t) => t.redirected),
    "child saw the direction",
    60_000,
  );
  await ctx.shot("1375-redirect-delivered");
  if (!/Direction sent/u.test(report.redirectFeedback)) throw new Error(report.redirectFeedback);
  report.checks.push("1375: Redirect delivered the direction to the running subagent");

  // 3. Stale owner: the owning runtime goes away while a live row is open.
  await ctx.phase("stale-owner");
  await backToWorkspace();
  const staleTitle = "Keep running for the stale check. [[DOT:stale]]";
  await startDotTask(projectA, staleTitle);
  await waitFor(() => report.liveTurns.some((t) => t.marker === "stale"), "stale task turn");
  await openSettingsDot();
  const staleRow = await expandLive(page, staleTitle);
  await staleRow.getByTestId("settings-dot-stop-task").waitFor({ timeout: 30_000 });
  // The owner is the agent process the Host started for project A: its pid comes from the Host's
  // own "Orvlet agent process started" log line (process titles hide the script path from pgrep).
  const agents = [await ownerAgentPid(ctx.home, projectA)].filter(Boolean).map(String);
  report.staleOwner = { killedAgentProcesses: agents.length };
  // Which processes these are (the owner must be an `orvlet.cjs app-server --stdio` agent).
  report.staleOwner.killedCommands = agents.length
    ? (
        await run("/bin/ps", ["-o", "pid=,command=", "-p", agents.join(",")]).catch(() => ({
          stdout: "",
        }))
      ).stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => line.replace(/\/var\/folders\/\S+/gu, "<tmp>").slice(0, 240))
    : [];
  const staleStop = staleRow.getByTestId("settings-dot-stop-task");
  const turnsBefore = report.liveTurns.length;
  for (const pid of agents) {
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch {}
  }
  // Use the Stop control rendered from the dead run right away: owner fencing must answer it stale
  // (or not found) instead of stopping anything in a restarted agent process.
  report.staleOwner.clickedOldControl = (await staleStop.count()) > 0;
  if (report.staleOwner.clickedOldControl)
    await staleStop.click({ timeout: 2_000 }).catch(() => {});
  report.staleOwner.stopAfterKill = await waitFor(
    async () => {
      if (!(await staleRow.count())) return "row left the live list";
      const text = await staleRow.innerText({ timeout: 1_000 }).catch(() => "");
      return (
        text.match(
          /This control was for an earlier run of the task\.|This task could not be stopped\.|Stop requested\.|Stop could not be sent\./u,
        )?.[0] ?? false
      );
    },
    "outcome of the old control",
    30_000,
  ).catch(() => "no outcome");
  report.staleOwner.rejected = /earlier run|could not be stopped|could not be sent/u.test(
    report.staleOwner.stopAfterKill,
  );
  await ctx.shot("1375-stale-owner-stop");
  // The dead owner also takes the projection out of the live state (controls hidden).
  const seen = [];
  await waitFor(
    async () => {
      const text = await staleRow.innerText({ timeout: 1_000 }).catch(() => "");
      const controls = await staleRow.getByTestId("settings-dot-stop-task").count();
      seen.push({ at: Date.now(), controls, text: text.replace(/\s+/gu, " ").slice(0, 160) });
      return controls === 0;
    },
    "stale live row hides its controls",
    30_000,
  ).catch(() => undefined);
  report.staleOwner.observed = seen.slice(0, 3).concat(seen.slice(-2));
  report.staleOwner.controlsHidden = seen.some((entry) => entry.controls === 0);
  report.staleOwner.statusAfterKill = await reportStatus(page, staleTitle);
  report.staleOwner.modelTurnsAfterKill = report.liveTurns.length - turnsBefore;
  await ctx.shot("1375-stale-owner");
  if (report.staleOwner.clickedOldControl && report.staleOwner.rejected) {
    report.checks.push("1375: a Stop rendered from the dead run was rejected, not forwarded");
  }

  // 4. Lease cleanup: closing the row releases the task's projection lease.
  await ctx.phase("lease-cleanup");
  const toggle = staleRow.getByRole("button", { name: /live work/u });
  if (await toggle.count()) await toggle.click();
  await backToWorkspace();
  // A new draft holds its own pane lease (draft prewarm session); task leases must all be released.
  const draftLeaseStart = (await rendererLeaseLog(ctx.home)).length;
  await page
    .getByRole("button", { name: /^New task/u })
    .first()
    .click();
  await delay(2_500);
  // Every task projection leased cold during these phases ends with a release to refCount 0.
  const lines = await rendererLeaseLog(ctx.home);
  const events = lines.slice(leaseLogStart).map((line) => JSON.parse(line));
  // Topics first leased after the New task click belong to the new draft pane, which is on screen.
  const draftTopics = new Set(
    lines
      .slice(draftLeaseStart)
      .map((line) => JSON.parse(line))
      .filter((e) => e.event === "v4.session_data.acquire")
      .map((e) => e.topic),
  );
  const taskTopics = [
    ...new Set(
      events.filter((e) => e.openKind === "cold" && !draftTopics.has(e.topic)).map((e) => e.topic),
    ),
  ];
  report.leaseCleanup = taskTopics.map((topic) => {
    const last = events.filter((e) => e.topic === topic).at(-1);
    return { topic, last: last?.event, refCount: last?.refCount, status: last?.status };
  });
  report.draftLeases = [...draftTopics];
  report.leaseCleanupOk =
    taskTopics.length > 0 &&
    report.leaseCleanup.every(
      (entry) => entry.last === "v4.session_data.release" && entry.refCount === 0,
    );
  if (report.leaseCleanupOk) {
    report.checks.push(
      `1375: all ${taskTopics.length} task leases released to 0; ${draftTopics.size} held by the open draft`,
    );
  }
}
