// Background tasks pane in the source desktop app (specs/background-tasks.md; ledger row 1581).
//
// One scripted loopback model turn starts, in a disposable profile: a shell command in the
// background, a Monitor watching it, a background agent and a dynamic workflow with two phases.
// The pane (side pane add menu) must list each with its kind, state, elapsed time and token use;
// the workflow expands into phases and a per-agent row with model, tokens and time; the shell
// command shows its output tail and stops from the pane (the monitor then finishes); finished
// tasks stay listed.
//
// Isolation: disposable HOME under TMPDIR, mock keychain, no runtime detection, voice, computer
// use and pet off, no fixed remote debugging port. The only model is the scripted server on
// 127.0.0.1; no live microphone, camera or screen capture.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { approveOnceIfAsked, desktopAppPath, launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

process.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const CHILD_MARKER = "CHILD-TASK-pane-1581";
const WORKFLOW_MARKER = "WORKFLOW-ASK-pane-1581";
const PROMPT = "Start the background work for the pane";

const toolResultOf = (body) => {
  const tool = [...(body.messages ?? [])].reverse().find((message) => message.role === "tool");
  return typeof tool?.content === "string" ? tool.content : JSON.stringify(tool?.content ?? "");
};

let commandId = "";
let parentRequests = 0;
const model = await startFakeModel([], {
  respond: (body) => {
    const sent = JSON.stringify(body.messages ?? []);
    if (sent.includes(CHILD_MARKER) && !sent.includes(PROMPT)) return { text: ["Child finished."] };
    if (sent.includes(WORKFLOW_MARKER) && !sent.includes(PROMPT)) return { text: ["Reviewed: all good."] };
    parentRequests += 1;
    if (parentRequests === 1) {
      return { toolCall: { id: "call_bash", name: "Bash", arguments: { command: "echo pane-ready; sleep 600", run_in_background: true, description: "Long sleeper" } } };
    }
    if (parentRequests === 2) {
      commandId = /ID:\s*([A-Za-z0-9_-]+)/u.exec(toolResultOf(body))?.[1] ?? "";
      return { toolCall: { id: "call_monitor", name: "Monitor", arguments: { task_id: commandId, filter: "never-matches" } } };
    }
    if (parentRequests === 3) {
      return { toolCall: { id: "call_agent", name: "Agent", arguments: { description: "Helper task", prompt: `${CHILD_MARKER}: report done.`, subagent_type: "general-purpose", run_in_background: true } } };
    }
    if (parentRequests === 4) {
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
    return { text: ["Background work started."] };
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
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);

const report = {
  directory,
  scope:
    "Source Electron app on a disposable profile -> real agent over stdio -> scripted loopback model; Background tasks side pane read through the DOM",
  home: fixture.home,
  build: JSON.parse(await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8")),
  checks: [],
  errors: [],
  passed: false,
};
const save = () => writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
const check = async (name, detail) => {
  report.checks.push(detail === undefined ? { name } : { name, ...detail });
  console.log(`[background-tasks-real-app] OK ${name}`);
  await save();
};

let app;
let page;
try {
  ({ app, page } = await launchDesktop(fixture, "Orvlet background tasks"));
  page.on("pageerror", (error) => report.errors.push(error.message));
  const shot = (name) => page.screenshot({ path: join(directory, `${name}.png`), timeout: 10_000 });

  const composer = page.getByTestId("v4-composer-input");
  await composer.fill(PROMPT);
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
  // Approvals (Bash, CreateWorkflow) are answered with Allow once, like the user's click.
  await waitFor(async () => {
    await approveOnceIfAsked(page).catch(() => false);
    return (await page.getByText("Background work started.", { exact: true }).count()) > 0;
  }, "the task's final message", 120_000);
  assert.ok(commandId, "the model saw the background command's id");
  await check("The scripted turn started a shell command, a Monitor, a background agent and a workflow", { commandId });

  // Entry point: the composer's running-work button opens the pane (specs/background-tasks.md).
  await page.getByRole("button", { name: /background task/iu }).first().click();
  const pane = page.getByTestId("background-tasks-pane").filter({ visible: true });
  await pane.waitFor({ timeout: 20_000 });

  const rows = () =>
    pane.evaluate((root) =>
      [...root.querySelectorAll('[data-testid="background-task-row"]')].map((row) => ({
        key: row.getAttribute("data-background-task-key"),
        status: row.getAttribute("data-background-task-status"),
        label: row.querySelector("button[aria-expanded]")?.getAttribute("aria-label") ?? "",
        tokens: row.querySelector('[data-testid="background-task-tokens"]')?.textContent ?? null,
        elapsed: row.querySelector('button[aria-expanded] [aria-label^="Elapsed"]')?.textContent ?? null,
      })),
    );
  const byLabel = (list, prefix) => list.find((row) => row.label.startsWith(prefix));

  // 1. The kinds and states, with elapsed time.
  const listed = await waitFor(async () => {
    const list = await rows();
    const shell = byLabel(list, "Shell:");
    const monitor = byLabel(list, "Monitor:");
    const agent = byLabel(list, "Agent:");
    const workflow = byLabel(list, "Workflow:");
    return shell && monitor && agent && workflow && workflow.status === "completed" && agent.tokens ? list : false;
  }, "shell, monitor, agent and workflow rows with a finished agent and workflow", 90_000);
  const shell = byLabel(listed, "Shell:");
  const monitor = byLabel(listed, "Monitor:");
  const agent = byLabel(listed, "Agent:");
  const workflow = byLabel(listed, "Workflow:");
  assert.equal(shell.status, "running");
  assert.equal(monitor.status, "running");
  assert.ok(shell.elapsed && monitor.elapsed, "running tasks show elapsed time");
  assert.match(agent.tokens, /tokens$/u, "the finished agent shows its token use");
  assert.match(workflow.tokens ?? "", /tokens$/u, "the workflow shows its token use");
  await shot("01-listed");
  await check("Each task is listed with its kind, state and elapsed time; the agent and the workflow show token use", { rows: listed });

  // 2. The workflow expands into phases and a per-agent row with model, tokens and time.
  const workflowRow = pane.locator(`[data-background-task-key="${workflow.key}"]`);
  await workflowRow.locator("button[aria-expanded]").click();
  const detail = workflowRow.getByTestId("background-task-workflow-detail");
  await detail.waitFor({ timeout: 10_000 });
  const phases = await detail.getByTestId("background-task-phase").allInnerTexts();
  assert.equal(phases.length, 2, JSON.stringify(phases));
  assert.match(phases[0], /^Plan/u);
  assert.match(phases[1], /^Wrap up/u);
  const agentLines = await detail.getByTestId("background-task-agent").allInnerTexts();
  assert.equal(agentLines.length, 1, JSON.stringify(agentLines));
  assert.match(agentLines[0], /Completed/u);
  assert.match(agentLines[0], /fixture-model|fixture/u, "the agent line names its model");
  assert.match(agentLines[0], /\d[\d.]*k? tokens/u, "the agent line shows its tokens");
  assert.match(agentLines[0], /\d+s/u, "the agent line shows its time");
  await shot("02-workflow-expanded");
  await check("The workflow expands into its phases and a per-agent row with model, tokens and time", { phases, agentLines });

  // 3. The shell command: output tail, then Stop from the pane; the monitor finishes, tasks stay listed.
  const shellRow = pane.locator(`[data-background-task-key="${shell.key}"]`);
  await shellRow.locator("button[aria-expanded]").click();
  await waitFor(async () => (await shellRow.getByTestId("background-task-output").innerText().catch(() => "")).includes("pane-ready"), "the command's output tail", 30_000);
  await shot("03-shell-output");
  await shellRow.getByTestId("background-task-stop").click();
  const after = await waitFor(async () => {
    const list = await rows();
    const stopped = byLabel(list, "Shell:");
    const ended = byLabel(list, "Monitor:");
    return stopped && ended && stopped.status !== "running" && ended.status !== "running" ? list : false;
  }, "the shell and its monitor to leave Running", 60_000);
  assert.ok(byLabel(after, "Agent:"), "finished tasks stay listed");
  assert.ok(byLabel(after, "Workflow:"), "finished tasks stay listed");
  await shot("04-after-stop");
  await check("Output tail shown; Stop from the pane ended the shell and its monitor; finished tasks stay listed", { rows: after });

  // PROBE (verifier): Open output, Stop on a finished row, composer not blocked.
  const stopCount = await shellRow.getByTestId("background-task-stop").count();
  await check("PROBE stopped shell shows no Stop control", { stopCount });
  assert.equal(stopCount, 0);
  const openBtn = shellRow.getByTestId("background-task-open");
  await openBtn.click();
  await page.getByTestId("background-bash-details").filter({ visible: true }).first().waitFor({ timeout: 20_000 });
  const detailText = await page.getByTestId("background-bash-scroll").filter({ visible: true }).first().innerText().catch(() => "");
  await shot("05-output-tab");
  await check("PROBE Open output opened the output tab", { containsReady: detailText.includes("pane-ready"), detailText: detailText.slice(0, 200) });
  const wfOpen = await pane.locator(`[data-background-task-key="${workflow.key}"]`).getByTestId("background-task-open").count();
  const agOpen = await pane.locator(`[data-background-task-key="${agent.key}"]`).getByTestId("background-task-open").count();
  await check("PROBE open buttons on workflow/agent rows", { wfOpen, agOpen });
  await composer.fill("still typing while pane open");
  assert.equal(await composer.inputValue().catch(async () => await composer.innerText()), "still typing while pane open");
  await check("PROBE composer accepts input with pane open");
  assert.deepEqual(report.errors, [], "no page errors");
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
  if (app) {
    await quitDesktop(app).catch(() => {
      try {
        process.kill(-app.process().pid, "SIGKILL");
      } catch {
        app.process().kill("SIGKILL");
      }
    });
  }
  await model.close().catch(() => {});
  await save();
  console.log(JSON.stringify({ passed: report.passed, directory, checks: report.checks.length, failure: report.failure?.split("\n")[0] }));
  if (!process.env.ORVLET_TEST_OUT_DIR) await fixture.cleanup().catch(() => {});
}
if (!report.passed) process.exitCode = 1;
