// Real Electron acceptance for specs/cross-session-messaging-v153-row-1378.md with a remote owning
// Host (row 1378): two tasks in a real SSH remote workspace message each other through the remote
// Host, and workspace identity keeps local and remote tasks apart. Run through
// scripts/verify-cross-session-messaging-remote.mjs.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { startScriptedModel } from "../../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, textOf, waitFor } from "./desktop-acceptance-helpers.mjs";
import { connectRemoteWorkspace, startLanRelay, remoteProcessEvidence, startRemoteWorkspace, stopRemoteWorkspace } from "./remote-workspace-acceptance-helpers.mjs";

const UNTRUSTED = "Untrusted message from another Orvlet task";
const HELD = "REMOTE-HELD-PAYLOAD summarize the remote build";
const ACCEPTED = "REMOTE-ACCEPTED-PAYLOAD run the slow step";
const reminder = (m) => m.role === "user" && textOf(m.content).trimStart().startsWith("<system-reminder>");
const visible = (body) => (body.messages ?? []).filter((m) => !reminder(m));
const lastUserText = (body) => textOf([...visible(body)].reverse().find((m) => m.role === "user")?.content);
const toolResults = [];
const model = await startScriptedModel((body) => {
  const last = visible(body).at(-1) ?? {};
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
    const text = user.includes(ACCEPTED) ? "B handled the accepted remote message slowly." : "B handled the released remote message.";
    return user.includes(ACCEPTED) ? { text, streamDelaysMs: Array.from(text, () => 150) } : { text };
  }
  const match = /CMD (\S+)(?: (\S+))?(?: ([\s\S]+))?/u.exec(user);
  if (!match) return { text: "Ready." };
  const [, verb, arg, rest] = match;
  if (verb === "policy") return { toolCall: { name: "app_set_inbound_message_policy", arguments: { policy: arg } } };
  if (verb === "list") return { toolCall: { name: "app_list_tasks", arguments: {} } };
  if (verb === "send" || verb === "send-then-wait") return { toolCall: { name: "app_message_task", arguments: { task_id: arg, message: rest.trim() } } };
  if (verb === "pending") return { toolCall: { name: "app_list_pending_messages", arguments: {} } };
  if (verb === "resolve") {
    return { toolCall: { name: "app_resolve_pending_message", arguments: { message_id: rest.trim(), from_task_id: arg, message_preview: HELD, decision: "accept" } } };
  }
  return { text: "Unknown command." };
});
const properties = { promptProfile: "full" };
const relay = await startLanRelay(model.port);
const fixture = await createAcpHome(relay.port, undefined, { modelHost: relay.host, modelProperties: properties });
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const output = await mkdtemp(join(tmpdir(), "orvlet-message-remote-"));
const local = join(fixture.home, "local project");
await mkdir(local);
await writeFile(join(fixture.home, ".orvlet/v2/setting.json"), JSON.stringify({
  desktopChromiumHardwareAccelerationEnabled: false, settingsSyncFirstRunPromptHandled: true,
  lastWorkspaceSession: [{ kind: "local", workspacePath: local, workspacePurpose: "project" }], recentProjects: [local],
}));
const report = { directory: fixture.home, output, checks: [], errors: [], passed: false };
let desktop;
let page;
let sshd;
const check = (name, extra = {}) => {
  report.checks.push({ name, ...extra });
  console.log(`ok - ${name}`);
};
// The visible task pane (a session group keeps other panes mounted).
const pane = () => page.locator("[data-session-id]").filter({ has: page.getByTestId("v4-composer-input") }).filter({ visible: true });
const sessionId = () => pane().first().getAttribute("data-session-id");
async function submit(text) {
  const composer = page.getByTestId("v4-composer-input").filter({ visible: true }).first();
  await waitFor(() => composer.isEditable(), "composer ready", 60_000);
  await composer.fill(text);
  await composer.press("Escape");
  // A remote workspace's model list comes from the remote Host; wait until it offers a model.
  await waitFor(() => page.getByTestId("v4-composer-send").filter({ visible: true }).first().isEnabled(), "send enabled (remote model available)", 90_000);
  await page.getByTestId("v4-composer-send").filter({ visible: true }).first().click();
}
async function command(text, pattern, timeoutMs = 60_000) {
  const before = toolResults.length;
  await submit(text);
  return waitFor(async () => {
    await approveOnceIfAsked(page);
    return toolResults.slice(before).find((entry) => pattern.test(entry)) ?? false;
  }, `tool result ${pattern}`, timeoutMs);
}
async function persistedId() {
  return waitFor(async () => {
    const id = await sessionId();
    return id && id !== "draft" ? id : false;
  }, "persisted task id", 60_000);
}
async function newTask(text, projectName, known) {
  // The project's own New task action in the sidebar (a remote project has a cloud icon row).
  const project = page.locator('[data-testid^="workspace-item-"]').filter({ hasText: projectName }).first();
  await project.hover();
  const button = project.getByRole("button", { name: /New task/u }).first();
  if (await button.count()) await button.click();
  else await submit("/new");
  await waitFor(async () => (await sessionId()) === "draft", "new task draft");
  const turns = model.turnRequests.length;
  await submit(text);
  await waitFor(() => model.turnRequests.length > turns, "task turn", 120_000);
  return waitFor(async () => {
    const id = await sessionId();
    return id && id !== "draft" && !known.includes(id) ? id : false;
  }, "new persisted task id", 60_000);
}
async function openTask(id) {
  await page.locator(`[data-task-item-key*="${id}"]`).first().click();
  await waitFor(async () => (await sessionId()) === id, `task ${id} selected`);
}
const requestsFor = (needle) => model.turnRequests.filter((body) => lastUserText(body).includes(UNTRUSTED) && JSON.stringify(body.messages ?? []).includes(needle));

try {
  console.log(`Remote cross-session acceptance directory: ${fixture.home} (sshd output ${output})`);
  // A local task first: it must never see the remote tasks.
  await (async () => {
    desktop = await launchDesktop(fixture, "Orvlet remote messaging acceptance");
    page = desktop.page;
    page.on("pageerror", (error) => report.errors.push(error.message));
  })();
  await submit("Local task L.");
  await page.getByText("Ready.", { exact: true }).first().waitFor({ timeout: 60_000 });
  const taskL = await persistedId();

  sshd = await startRemoteWorkspace({ output });
  report.remoteIdentity = await connectRemoteWorkspace(page, sshd, fixture.home, output);
  const turnsBeforeB = model.turnRequests.length;
  await submit("Remote task B.");
  await waitFor(() => model.turnRequests.length > turnsBeforeB, "remote task B turn", 120_000);
  const taskB = await persistedId();
  assert.notEqual(taskB, taskL);
  assert.ok(JSON.stringify(model.turnRequests.at(-1)).includes(sshd.workspace), "task B runs in the remote workspace");
  report.remoteProcesses = await remoteProcessEvidence(sshd);
  assert.ok(report.remoteProcesses.remoteServer);
  check("Two workspaces: local task L and remote task B on the remote Host", { taskL, taskB, identity: report.remoteIdentity, remoteProcesses: report.remoteProcesses });

  await command("CMD policy hold", /hold/u);
  const taskA = await newTask("Remote task A.", "remote-clip-project", [taskB, taskL]);
  assert.ok(JSON.stringify(model.turnRequests.at(-1)).includes(sshd.workspace), "task A runs in the remote workspace");
  const listing = await command("CMD list", /sess_/u);
  assert.ok(listing.includes(taskB), "A lists B");
  assert.ok(!listing.includes(taskL), "A does not list the local task L");
  check("Remote task A lists remote task B and not the local task", { taskA });

  const held = await command(`CMD send ${taskB} ${HELD}`, /held for approval|refuses|accepted|No live task/u);
  assert.match(held, /held for approval/u);
  assert.equal(requestsFor(HELD).length, 0);
  check("A message to the remote hold-policy task is held by the remote Host");

  await openTask(taskB);
  const pending = await command("CMD pending", /REMOTE-HELD-PAYLOAD|held task message/u);
  const messageId = /Untrusted task message (\S+) from /u.exec(pending)?.[1];
  assert.ok(messageId, pending.slice(0, 300));
  await command(`CMD resolve ${taskA} ${messageId}`, /admitted|refused|changed/u);
  await waitFor(() => requestsFor(HELD).length > 0, "held message reaches B's model", 60_000);
  check("Remote task B accepts the held message and it reaches B with the untrusted marker", { messageId });
  await page.getByText("B handled the released remote message.", { exact: true }).first().waitFor({ timeout: 60_000 });

  await command("CMD policy accept", /accept/u);
  await openTask(taskA);
  const idle = await command(`CMD send-then-wait ${taskB} ${ACCEPTED}`, /reached an idle input boundary|did not reach/u, 90_000);
  assert.match(idle, /reached an idle input boundary/u);
  assert.ok(requestsFor(ACCEPTED).length > 0);
  check("An accepted message runs in remote task B and A is told when B goes idle on the remote Host");

  await openTask(taskL);
  const localListing = await command("CMD list", /sess_|No other|no other|tasks/u);
  assert.ok(!localListing.includes(taskA) && !localListing.includes(taskB), `local listing excludes remote tasks: ${localListing.slice(0, 300)}`);
  const crossSend = await command(`CMD send ${taskB} must not cross workspaces`, /No live task|not available|refuses|held|accepted/u);
  assert.match(crossSend, /No live task|not available/u);
  check("The local task cannot see or message remote tasks: identity, not path, scopes routing", { localListing: localListing.slice(0, 200), crossSend: crossSend.slice(0, 200) });
  assert.deepEqual(report.errors, [], "no renderer page errors");
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  await page?.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  if (desktop) await quitDesktop(desktop.app).catch(() => {});
  try {
    process.kill(-desktop?.app.process().pid, "SIGKILL");
  } catch {}
  await stopRemoteWorkspace(sshd, output);
  await relay.close();
  report.relayRefusedForeignConnections = relay.refused();
  await model.close();
  report.toolResults = toolResults.map((entry) => entry.replace(/\s+/gu, " ").slice(0, 240));
  report.limitations = "The SSH host is this Mac (unprivileged loopback sshd, separate HOME and keys); not a Linux host or a real network. Source Electron app, scripted loopback model.";
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
}
