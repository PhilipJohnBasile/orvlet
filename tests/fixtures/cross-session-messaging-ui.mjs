// Real Electron acceptance for specs/cross-session-messaging-v153-row-1378.md: two independent
// tasks in one project on the source desktop app, a scripted loopback model and a disposable
// profile. Task A lists tasks, messages task B under each of B's inbound policies (hold, refuse,
// accept), waits for B to go idle, and a held message survives an app restart before B accepts it.
// Run through scripts/verify-cross-session-messaging.mjs.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { startScriptedModel } from "../../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, textOf, waitFor } from "./desktop-acceptance-helpers.mjs";

const UNTRUSTED = "Untrusted message from another Orvlet task";
const HELD = "HELD-PAYLOAD please summarize the build log";
const REFUSED = "REFUSED-PAYLOAD this must never arrive";
const ACCEPTED = "ACCEPTED-PAYLOAD run the slow step";
const IDLE_TIMEOUT_TARGET = { pending: false };

// Runtime reminders arrive as extra user messages; they are not the user's command.
const reminder = (m) => m.role === "user" && textOf(m.content).trimStart().startsWith("<system-reminder>");
const visible = (body) => (body.messages ?? []).filter((m) => !reminder(m));
const lastOf = (body) => visible(body).at(-1) ?? {};
const lastUserText = (body) => textOf([...visible(body)].reverse().find((m) => m.role === "user")?.content);
const toolResults = [];
const approvals = [];

const model = await startScriptedModel((body) => {
  const last = lastOf(body);
  if (last.role === "tool") {
    const content = textOf(last.content);
    toolResults.push(content);
    const command = /CMD (\S+)(?: (\S+))?/u.exec(lastUserText(body));
    if (command?.[1] === "send-then-wait" && /accepted into task/u.test(content)) {
      return { toolCall: { name: "app_wait_task_idle", arguments: { task_id: command[2], timeout_ms: 20_000 } } };
    }
    return { text: `Tool said: ${content.replace(/\s+/gu, " ").slice(0, 160)}` };
  }
  const user = lastUserText(body);
  if (user.includes(UNTRUSTED)) {
    // B's turn for an admitted message; the accepted one streams slowly so A can wait for idle.
    const text = user.includes(ACCEPTED) ? "B handled the accepted message slowly." : "B handled the released message.";
    return user.includes(ACCEPTED) ? { text, streamDelaysMs: Array.from(text, () => 150) } : { text };
  }
  const match = /CMD (\S+)(?: (\S+))?(?: ([\s\S]+))?/u.exec(user);
  if (!match) return { text: "Ready." };
  const [, verb, arg, rest] = match;
  if (verb === "policy") return { toolCall: { name: "app_set_inbound_message_policy", arguments: { policy: arg } } };
  if (verb === "list") return { toolCall: { name: "app_list_tasks", arguments: {} } };
  if (verb === "send" || verb === "send-then-wait") {
    return { toolCall: { name: "app_message_task", arguments: { task_id: arg, message: rest.trim() } } };
  }
  if (verb === "wait-long") {
    return { toolCall: { name: "app_wait_task_idle", arguments: { task_id: arg, timeout_ms: 20_000 } } };
  }
  if (verb === "wait") {
    IDLE_TIMEOUT_TARGET.pending = true;
    return { toolCall: { name: "app_wait_task_idle", arguments: { task_id: arg, timeout_ms: 2_000 } } };
  }
  if (verb === "pending") return { toolCall: { name: "app_list_pending_messages", arguments: {} } };
  if (verb === "resolve") {
    return {
      toolCall: {
        name: "app_resolve_pending_message",
        arguments: { message_id: rest.trim(), from_task_id: arg, message_preview: HELD, decision: "accept" },
      },
    };
  }
  return { text: "Unknown command." };
});

const fixture = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full" } });
const workspace = join(fixture.home, "messaging project");
await mkdir(workspace);
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    desktopChromiumHardwareAccelerationEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
    recentProjects: [workspace],
  }),
);
const report = { directory: fixture.home, checks: [], errors: [], passed: false };
let desktop;
let page;
const check = (name, extra = {}) => {
  report.checks.push({ name, ...extra });
  console.log(`ok - ${name}`);
};
const pane = () => page.locator("[data-session-id]").filter({ has: page.getByTestId("v4-composer-input") });
const sessionId = () => pane().first().getAttribute("data-session-id");

async function submit(text) {
  const composer = page.getByTestId("v4-composer-input");
  await composer.fill(text);
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
}
/** Sends a command and approves every prompt until a tool result matching `pattern` arrives. */
async function command(text, pattern, timeoutMs = 45_000) {
  const before = toolResults.length;
  await submit(text);
  const result = await waitFor(async () => {
    const panel = page.getByTestId("permission-panel");
    const prompt = (await panel.count()) ? await panel.first().evaluate((node) => node.textContent ?? "").catch(() => "") : "";
    // Approve only a prompt whose text was read, so every approval is recorded with what it showed.
    if (prompt.includes("Allow") && (await approveOnceIfAsked(page))) {
      approvals.push({ command: text.split(" ").slice(0, 2).join(" "), showsPayload: prompt.includes("send a message to another task") ? prompt.includes(text.split(" ").slice(3).join(" ")) : null, prompt: prompt.slice(0, 600) });
      if (/PAYLOAD/u.test(text)) await page.screenshot({ path: join(fixture.home, `approval-${approvals.length}.png`) }).catch(() => {});
    }
    return toolResults.slice(before).find((entry) => pattern.test(entry)) ?? false;
  }, `tool result ${pattern}`, timeoutMs);
  return result;
}
async function openTask(id) {
  await page.locator(`[data-task-item-key*="${id}"]`).first().click();
  await waitFor(async () => (await sessionId()) === id, `task ${id} selected`);
}
async function newTask(text, reply) {
  await submit("/new");
  await waitFor(async () => (await sessionId()) === "draft", "new task draft");
  await submit(text);
  await page.getByText(reply, { exact: true }).first().waitFor({ timeout: 30_000 });
  return waitFor(async () => {
    const id = await sessionId();
    return id && id !== "draft" ? id : false;
  }, "persisted task id");
}
const requestsContaining = (needle) => model.turnRequests.filter((body) => JSON.stringify(body.messages ?? []).includes(needle));
async function launch() {
  desktop = await launchDesktop(fixture, "Orvlet cross-session acceptance");
  page = desktop.page;
  page.on("pageerror", (error) => report.errors.push(error.message));
}

try {
  console.log(`Cross-session messaging acceptance directory: ${fixture.home}`);
  await launch();
  await submit("Task B: wait for messages.");
  await page.getByText("Ready.", { exact: true }).first().waitFor({ timeout: 30_000 });
  const taskB = await waitFor(async () => {
    const id = await sessionId();
    return id && id !== "draft" ? id : false;
  }, "task B id");
  await command("CMD policy hold", /hold|Hold/u);
  check("Task B sets its inbound policy to hold through an approved app-control call", { taskB });

  const taskA = await newTask("Task A: the sender.", "Ready.");
  assert.notEqual(taskA, taskB);
  const listing = await command("CMD list", new RegExp(taskB, "u"));
  assert.ok(!listing.includes(`"${taskA}"`) || listing.includes(taskB), "listing names B");
  check("Task A lists the other live task in the same project", { taskA });

  const held = await command(`CMD send ${taskB} ${HELD}`, /held for approval|refuses|accepted/u);
  assert.match(held, /held for approval/u);
  assert.equal(requestsContaining(HELD).filter((b) => lastUserText(b).includes(UNTRUSTED)).length, 0);
  check("A message to a hold-policy task is held and does not enter B's input");

  // Restart the app: the held message must persist.
  assert.equal(await quitDesktop(desktop.app), 0);
  await launch();
  await openTask(taskB);
  const pending = await command("CMD pending", /HELD-PAYLOAD|held task message/u);
  const messageId = /Untrusted task message (\S+) from /u.exec(pending)?.[1];
  assert.ok(pending.includes(HELD), "held message listed after restart");
  assert.ok(messageId, `message id in ${pending.slice(0, 300)}`);
  check("The held message survives an app restart and is listed in B's inbox");

  const before = model.turnRequests.length;
  await command(`CMD resolve ${taskA} ${messageId}`, /admitted|refused|changed/u);
  await waitFor(() => requestsContaining(HELD).some((b) => lastUserText(b).includes(UNTRUSTED)), "held message reaches B's model");
  assert.ok(model.turnRequests.length > before);
  check("Accepting the held message admits it to B's input with the untrusted marker");

  await page.getByText("B handled the released message.", { exact: true }).first().waitFor({ timeout: 30_000 });
  await command("CMD policy refuse", /refuse|Refuse/u);
  await openTask(taskA);
  const refused = await command(`CMD send ${taskB} ${REFUSED}`, /refuses|held|accepted/u);
  assert.match(refused, /refuses messages/u);
  assert.equal(requestsContaining(REFUSED).filter((b) => lastUserText(b).includes(UNTRUSTED)).length, 0);
  check("A refuse-policy task rejects the message and nothing reaches its model");

  const idleTimeout = await command(`CMD wait ${taskB}`, /idle input boundary/u);
  assert.match(idleTimeout, /did not reach an idle input boundary/u);
  check("Waiting on an already idle task times out instead of reporting a stale snapshot as a transition");

  await openTask(taskB);
  await command("CMD policy accept", /accept|Accept/u);
  await openTask(taskA);
  const idle = await command(`CMD send-then-wait ${taskB} ${ACCEPTED}`, /reached an idle input boundary|did not reach/u, 60_000);
  assert.match(idle, /reached an idle input boundary/u);
  assert.ok(requestsContaining(ACCEPTED).some((b) => lastUserText(b).includes(UNTRUSTED)), "accepted message reached B");
  check("An accept-policy task runs the message as untrusted input and A is told when B goes idle");
  const sends = approvals.filter((entry) => entry.prompt.includes("send a message to another task"));
  assert.ok(sends.length >= 3 && sends.every((entry) => entry.showsPayload), `sender approvals show the exact message: ${JSON.stringify(approvals)}`);
  const waits = approvals.filter((entry) => /app_wait_task_idle|goes idle/u.test(entry.prompt));
  assert.equal(waits.length, 2, "both idle waits asked first");
  assert.ok(waits.every((entry) => entry.prompt.includes("goes idle?") && entry.prompt.includes(taskB) && !entry.prompt.includes('"toolId"')), `wait prompts name the target: ${JSON.stringify(waits)}`);
  check("Every send and idle wait asked the user first; send prompts showed the exact message", { approvals: approvals.length });

  await openTask(taskB);
  await page.getByText("B handled the accepted message slowly.", { exact: true }).first().waitFor({ timeout: 30_000 });
  await page.screenshot({ path: join(fixture.home, "task-b.png"), fullPage: true });

  // Caller cancellation: A stops its own turn during a 20 s idle wait on an idle B.
  await openTask(taskA);
  const resultsBefore = toolResults.length;
  const bTurnsBefore = model.turnRequests.filter((b) => lastUserText(b).includes(UNTRUSTED)).length;
  await submit(`CMD wait-long ${taskB}`);
  await waitFor(async () => {
    const panel = page.getByTestId("permission-panel");
    const prompt = (await panel.count()) ? await panel.first().evaluate((node) => node.textContent ?? "").catch(() => "") : "";
    return prompt.includes("goes idle?") && (await approveOnceIfAsked(page));
  }, "long wait approval");
  await delay(2_000);
  const stopped = Date.now();
  await page.getByTestId("v4-stop").first().click();
  await waitFor(async () => (await page.getByTestId("v4-stop").count()) === 0, "A's turn stops", 10_000);
  const stopMs = Date.now() - stopped;
  await delay(20_000);
  const late = toolResults.slice(resultsBefore);
  assert.ok(stopMs < 10_000, `stop took ${stopMs} ms`);
  assert.ok(!late.some((entry) => /reached an idle input boundary/u.test(entry)), `no idle success after cancel: ${JSON.stringify(late)}`);
  assert.equal(model.turnRequests.filter((b) => lastUserText(b).includes(UNTRUSTED)).length, bTurnsBefore, "B is not changed");
  check("Stopping the caller during an idle wait ends the wait without an idle success or a change to B", { stopMs, lateToolResults: late });
  assert.deepEqual(report.errors, [], "no renderer page errors");
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  await page?.screenshot({ path: join(fixture.home, "failure.png"), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  if (desktop) await quitDesktop(desktop.app).catch(() => {});
  try {
    process.kill(-desktop?.app.process().pid, "SIGKILL");
  } catch {}
  await model.close();
  report.modelTurns = model.turnRequests.length;
  report.approvals = approvals;
  report.lastTurns = model.turnRequests.slice(-4).map((body) => {
    const last = (body.messages ?? []).at(-1) ?? {};
    return { lastRole: last.role, lastText: textOf(last.content).slice(0, 200), user: lastUserText(body).slice(0, 200) };
  });
  report.toolResults = toolResults.map((entry) => entry.replace(/\s+/gu, " ").slice(0, 240));
  report.limitations =
    "Source Electron app, one Local Host, two local tasks, scripted loopback model and disposable profile. No remote owner, packaged build or real model is claimed.";
  await writeFile(join(fixture.home, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
}
