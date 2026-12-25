// Disposable source Electron + real native sheets + renderer/Host queue owner. No real model.
import assert from "node:assert/strict";
import { mkdir, writeFile, realpath, readFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { launchDesktop, startScriptedModel, until } from "./fixtures/desktop-session.mjs";
import { mcpBridgeParamsSchemas } from "../packages/shared/src/mcp-bridge.ts";
import { callMcpBridge } from "../packages/shared/src/mcp-bridge-client.ts";
const exec = promisify(execFile);
const output = process.env.ORVLET_TEST_OUT_DIR || `/tmp/orvlet-row3176-electron-${process.pid}`;
await mkdir(output, { recursive: true });
const receipt = { checks: [], native: [], errors: [], output, scriptedModel: true, inApp: [], providerEvidence: [] };
const check = text => { receipt.checks.push(text); console.log(`PASS ${text}`); };
const textOf = content => typeof content === "string" ? content : JSON.stringify(content);
let targetId;
const operations = new Map();
let joinStarted = false, releaseJoin;
const model = await startScriptedModel((_text, body, offersTools) => {
  if (!offersTools) return { text: "Disposable task" };
  const lastUser = [...(body.messages || [])].reverse().find(message => message.role === "user");
  const text = textOf(lastUser?.content || "");
  const operation = [...operations.values()].find(value => text.includes(value.marker));
  if (operation) {
    const result = (body.messages || []).find(message => message.role === "tool" && message.tool_call_id === operation.callId);
    if (result) {
      operation.toolResult = textOf(result.content);
      receipt.providerEvidence.push({ marker: operation.marker, tool: operation.name, result: operation.toolResult });
      return { text: `Observed actual ${operation.name} result for ${operation.marker}.` };
    }
    const offered = body.tools.map(tool => tool.function?.name);
    if (!offered.includes(operation.name)) {
      assert.ok(offered.includes("ToolSearch"), `ToolSearch must discover ${operation.name}`);
      return { toolCall: { id: `${operation.callId}-discover`, name: "ToolSearch", arguments: { query: `select:${operation.name}` } } };
    }
    return { toolCall: { id: operation.callId, name: operation.name, arguments: operation.input } };
  }
  if (text.includes("PENDING_READ_QUESTION_TARGET_ROW3176") || text.includes("PENDING_READ_PERMISSION_TARGET_ROW3176")) {
    const question = text.includes("PENDING_READ_QUESTION_TARGET_ROW3176");
    const name = question ? "AskUserQuestion" : "Bash";
    const offered = body.tools.map(tool => tool.function?.name);
    if (!offered.includes(name)) return { toolCall: { id: `pending-discover-${name}`, name: "ToolSearch", arguments: { query: `select:${name}` } } };
    return { toolCall: { id: `pending-target-${name}`, name, arguments: question
      ? { questions: [{ question: "Which release should receive the pending-read proof?", header: "Release", multiSelect: false, options: [{ label: "Stable", description: "The stable release." }, { label: "Preview", description: "The preview release." }] }] }
      : { command: "printf pending_read_boundary > pending-proof.txt", description: "Write the disposable pending-read proof" } } };
  }
  if (text.includes("JOIN_MESSAGE_ROW3176")) {
    receipt.providerEvidence.push({ kind: "join-guide", lastUser: text, messages: body.messages });
    return { text: "The actual joined message reached the running target." };
  }
  if (text.includes("BUSY_JOIN_ROW3176")) {
    joinStarted = true;
    return new Promise(resolve => { releaseJoin = () => resolve({ text: "The controlled current response completed." }); });
  }
  if (text.includes("HOLD_ROW3176")) return { stall: true };
  if (text.includes("READ_ROW3176")) {
    const hasQueueResult = (body.messages || []).some(message => message.role === "tool" && textOf(message.content).includes("QUEUED_ROW3176"));
    if (hasQueueResult) return { text: "Live queue read completed." };
    const offered = body.tools.map(tool => tool.function?.name);
    if (!offered.includes("app_read_task_queue")) {
      if (!offered.includes("ToolSearch")) { receipt.errors.push("Neither ToolSearch nor app_read_task_queue was offered."); return { error: { status: 400, body: "Queue discovery is unavailable." } }; }
      return { toolCall: { id: "row3176-discover", name: "ToolSearch", arguments: { query: "select:app_read_task_queue" } } };
    }
    return { toolCall: { id: "row3176-read", name: "app_read_task_queue", arguments: { task_id: targetId } } };
  }
  return { text: "Disposable turn completed." };
});
let desktop, A, B;
const setting = {};
try {
  desktop = await launchDesktop({ modelPort: model.port, modelProperties: { contextWindow: 200_000, promptProfile: "full" }, name: "row3176-disposable", setting, extraEnv: { ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: "1" }, omitEnv: ["SSH_AUTH_SOCK", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY"], watchdogMs: 600_000, launchTimeoutMs: 120_000,
    beforeLaunch: async fixture => {
      A = await realpath(fixture.workspace); B = join(await realpath(fixture.home), "destination"); await mkdir(B);
      setting.lastWorkspaceSession = [A, B].map(workspacePath => ({ kind: "local", workspacePath, workspacePurpose: "project" }));
      setting.recentProjects = [A, B];
      await writeFile(join(fixture.home, ".orvlet", "v2", "mcp-bridge.json"), JSON.stringify({ version: 1, enabled: true }));
    },
  });
  const { app, page, home } = desktop;
  receipt.home = home; receipt.source = A; receipt.destination = B;
  const bridgeFilePath = join(home, "electron-profile", "mcp-bridge", "bridge.json");
  await until(() => readFile(bridgeFilePath).then(() => true, () => false), "disposable MCP bridge", 60_000);
  const call = (method, params) => callMcpBridge(method, params, { bridgeFilePath, client: { name: "Row3176 disposable acceptance", version: "1" } });
  async function nativeCall(method, params, button) {
    mcpBridgeParamsSchemas[method].parse(params);
    await page.screenshot({ path: join(output, `before-native-${receipt.native.length + 1}.png`) });
    const pending = call(method, params).then(result => ({ ok: true, result }), error => ({ ok: false, code: error.code, message: error.message }));
    const moveCheck = method === "tasks.move" ? `if sheetText does not contain "${A}" or sheetText does not contain "${B}" then error "The native sheet omitted the approved source or destination"` : "";
    const script = `tell application "System Events"
set p to first application process whose unix id is ${app.process().pid}
tell p
set frontmost to true
repeat 40
if exists sheet 1 of window 1 then
set sheetText to (value of every static text of sheet 1 of window 1) as text
${moveCheck}
click button "${button}" of sheet 1 of window 1
return sheetText
end if
delay 0.2
end repeat
error "Native sheet button was not found"
end tell
end tell`;
    const record = { method, button, nativeDialogUnmodified: true }; receipt.native.push(record);
    const clicked = await exec("osascript", ["-e", script], { timeout: 15_000 });
    record.nativeSheetText = clicked.stdout.trim();
    const outcome = await pending; record.outcome = outcome; return outcome;
  }
  const composer = () => page.getByTestId("v4-composer-input");
  const send = async text => { await composer().fill(text); await composer().press("Enter"); };
  await send("MOVE_ROW3176 disposable saved conversation");
  const saved = await until(async () => (await call("tasks.list", {})).tasks.find(task => task.workspace === A && task.status === "done"), "saved disposable task", 60_000);
  const declinedMove = await nativeCall("tasks.move", { taskId: saved.taskId, workspace: B }, "Don't Move");
  assert.equal(declinedMove.ok, false); assert.equal(declinedMove.code, "refused");
  assert.equal((await call("tasks.list", {})).tasks.find(task => task.taskId === saved.taskId).workspace, A);
  check("A declined real native move leaves the saved task in source A");
  const moved = await nativeCall("tasks.move", { taskId: saved.taskId, workspace: B }, "Move Task");
  assert.equal(moved.ok, true, JSON.stringify(moved)); assert.equal(moved.result.workspacePath, B);
  const destinationRow = await until(async () => (await call("tasks.list", {})).tasks.find(task => task.taskId === saved.taskId && task.workspace === B), "destination B task projection", 30_000);
  assert.ok(saved.createdAt > 0); assert.equal(destinationRow.createdAt, saved.createdAt);
  check("Accepted real native confirmation moves the saved id from A to B through the production renderer/Host/runtime path");
  // Select A's tab and create a new target; do not reuse the moved task's stale pane.
  const targetStart = await nativeCall("tasks.start", { workspace: A, prompt: "HOLD_ROW3176 keep this disposable target running", mode: "ask" }, "Start Task");
  assert.equal(targetStart.ok, true, JSON.stringify(targetStart)); targetId = targetStart.result.taskId;
  await until(async () => (await call("tasks.list", {})).tasks.find(task => task.taskId === targetId && task.workspace === A && task.status === "running"), "running target", 60_000);
  await call("tasks.open", { taskId: targetId });
  await composer().fill("QUEUED_ROW3176 original queue text"); await composer().press("ControlOrMeta+Enter");
  const queued = await until(async () => { const result = await call("tasks.queue", { taskId: targetId, action: "list" }); return result.total === 1 && result; }, "live queued message", 30_000);
  assert.match(queued.messages[0].text, /QUEUED_ROW3176/u);
  check("MCP queue read traverses the production renderer/Host live queue owner");
  const declinedDrain = await nativeCall("tasks.queue", { taskId: targetId, action: "drain", mode: "discard" }, "Don't Discard");
  assert.equal(declinedDrain.ok, false); assert.equal((await call("tasks.queue", { taskId: targetId, action: "list" })).total, 1);
  check("Declined real native discard leaves the live queued message intact");
  const reader = await nativeCall("tasks.start", { workspace: A, prompt: `READ_ROW3176 read the queue of task ${targetId}`, mode: "ask" }, "Start Task");
  assert.equal(reader.ok, true, JSON.stringify(reader));
  await until(() => model.requests.some(request => request.text.includes('"role":"tool"') && request.text.includes("QUEUED_ROW3176")), "in-app tool result contains live queue text", 60_000);
  check("The in-app app_read_task_queue tool crosses runtime stdio and Host/window routing to the same live owner");
  const discarded = await nativeCall("tasks.queue", { taskId: targetId, action: "drain", mode: "discard" }, "Discard Queued");
  assert.equal(discarded.ok, true, JSON.stringify(discarded)); assert.equal(discarded.result.drained, 1); assert.equal(discarded.result.total, 0);
  assert.equal((await call("tasks.queue", { taskId: targetId, action: "list" })).total, 0);
  check("Accepted real native discard drains through the actual queue CAS command and leaves the owner empty");
  await nativeCall("tasks.interrupt", { taskId: targetId }, "Stop Task");
  async function startListed(prompt) {
    const started = await nativeCall("tasks.start", { workspace: A, prompt, mode: "ask" }, "Start Task");
    assert.equal(started.ok, true, JSON.stringify(started));
    await until(async () => (await call("tasks.list", {})).tasks.find(task => task.taskId === started.result.taskId && task.workspace === A), "exact newly started task projection");
    return started.result.taskId;
  }
  async function inAppWrite(marker, name, input, allow, expectedText) {
    const operation = { marker, name, input, callId: `${marker}-call` }; operations.set(marker, operation);
    const actor = await startListed(marker);
    await call("tasks.open", { taskId: actor });
    const panel = page.getByTestId("permission-panel").first();
    await panel.waitFor({ timeout: 60_000 });
    const visible = await panel.innerText();
    for (const text of expectedText) assert.ok(visible.includes(text), `approval must show ${text}: ${visible}`);
    assert.equal(await panel.locator('[data-permission-option-kind="allowAlways"]').count(), 0, "write cannot be authorized permanently");
    const record = { marker, name, actor, input, allow, approvalText: visible }; receipt.inApp.push(record);
    await page.screenshot({ path: join(output, `${marker}-approval.png`) });
    const answer = panel.locator(`[data-permission-option-kind="${allow ? "allowOnce" : "rejectOnce"}"]`).first();
    await answer.click();
    await until(() => operation.toolResult, `actual ${name} result round-tripped to the provider`);
    record.toolResult = operation.toolResult;
    await until(async () => (await call("tasks.list", {})).tasks.find(task => task.taskId === actor && task.status === "done"), "in-app actor finished");
    return operation.toolResult;
  }
  const inAppSavedId = await startListed("SAVED_INAPP_ROW3176 independent conversation to move");
  const inAppSaved = await until(async () => (await call("tasks.list", {})).tasks.find(task => task.taskId === inAppSavedId && task.status === "done"), "saved in-app move target");
  const moveInput = { task_id: inAppSavedId, workspace: B };
  const refused = await inAppWrite("INAPP_MOVE_DENY_ROW3176", "app_move_task", moveInput, false, [inAppSavedId, A, B]);
  assert.match(refused, /denied|rejected|refused|not allow/iu);
  assert.equal((await call("tasks.list", {})).tasks.find(task => task.taskId === inAppSavedId).workspace, A);
  check("Denied in-app app_move_task approval leaves the actual saved binding at A");
  const moveResult = await inAppWrite("INAPP_MOVE_ALLOW_ROW3176", "app_move_task", moveInput, true, [inAppSavedId, A, B]);
  assert.ok(moveResult.includes(B), moveResult);
  const inAppDestination = await until(async () => (await call("tasks.list", {})).tasks.find(task => task.taskId === inAppSavedId && task.workspace === B), "in-app moved destination projection");
  assert.ok(inAppSaved.createdAt > 0); assert.equal(inAppDestination.createdAt, inAppSaved.createdAt);
  assert.equal((await call("tasks.list", {})).tasks.some(task => task.taskId === inAppSavedId && task.workspace === A), false);
  check("Allowed in-app app_move_task traverses approval, runtime stdio, Host/window and durable owner; same saved id and creation identity reach B");
  const discardTarget = await startListed("HOLD_ROW3176 in-app discard target");
  await call("tasks.open", { taskId: discardTarget });
  await composer().fill("DISCARD_INAPP_ROW3176 exact unsent content"); await composer().press("ControlOrMeta+Enter");
  await until(async () => (await call("tasks.queue", { taskId: discardTarget, action: "list" })).total === 1, "in-app discard queue");
  const discardInput = { task_id: discardTarget, mode: "discard" };
  const discardDenied = await inAppWrite("INAPP_DISCARD_DENY_ROW3176", "app_drain_task_queue", discardInput, false, [discardTarget, "Discard queued messages without sending"]);
  assert.match(discardDenied, /denied|rejected|refused|not allow/iu);
  assert.equal((await call("tasks.queue", { taskId: discardTarget, action: "list" })).total, 1);
  check("Denied in-app drain preserves the real queued item and never sends its content to the target provider");
  const discardResult = await inAppWrite("INAPP_DISCARD_ALLOW_ROW3176", "app_drain_task_queue", discardInput, true, [discardTarget, "Discard queued messages without sending"]);
  assert.match(discardResult, /"drained"\s*:\s*1/u); assert.match(discardResult, /"total"\s*:\s*0/u);
  assert.equal((await call("tasks.queue", { taskId: discardTarget, action: "list" })).total, 0);
  assert.equal(model.requests.some(request => request.text.includes("DISCARD_INAPP_ROW3176")), false);
  check("Allowed in-app discard drains through the live owner CAS path, returns total zero and never sends discarded text");
  assert.equal((await nativeCall("tasks.interrupt", { taskId: discardTarget }, "Stop Task")).ok, true);
  const joinTarget = await startListed("BUSY_JOIN_ROW3176 current work must finish before the guide is consumed");
  await until(() => joinStarted, "scripted provider holds current target work");
  await call("tasks.open", { taskId: joinTarget });
  await composer().fill("JOIN_MESSAGE_ROW3176 exact send-now guide"); await composer().press("ControlOrMeta+Enter");
  await until(async () => (await call("tasks.queue", { taskId: joinTarget, action: "list" })).total === 1, "queued Join message");
  const joinResult = await inAppWrite("INAPP_JOIN_ALLOW_ROW3176", "app_drain_task_queue", { task_id: joinTarget, mode: "send" }, true, [joinTarget, "Send queued messages now (Join)"]);
  assert.match(joinResult, /"drained"\s*:\s*1/u); assert.match(joinResult, /"total"\s*:\s*1/u);
  const pendingGuide = await call("tasks.queue", { taskId: joinTarget, action: "list" });
  assert.equal(pendingGuide.total, 1); assert.match(pendingGuide.messages[0].text, /JOIN_MESSAGE_ROW3176/u);
  assert.equal(receipt.providerEvidence.some(item => item.kind === "join-guide"), false, "Join must wait for current provider work, rather than interrupt it");
  assert.equal((await call("tasks.list", {})).tasks.find(task => task.taskId === joinTarget)?.status, "running");
  receipt.joinBeforeRelease = { total: 1, originalProviderResponsePending: true, guideNotConsumedYet: true };
  releaseJoin();
  await until(() => receipt.providerEvidence.some(item => item.kind === "join-guide"), "actual target provider consumes joined guide");
  await until(async () => (await call("tasks.list", {})).tasks.find(task => task.taskId === joinTarget && task.status === "done"), "joined target finishes");
  assert.equal((await call("tasks.queue", { taskId: joinTarget, action: "list" })).total, 0);
  check("In-app send-now/Join drains through the owner while work runs, then delivers the exact queued guide to the actual target provider");
  assert.equal(receipt.providerEvidence.filter(item => item.kind === "join-guide").length, 1, "the guide reaches the target provider exactly once");
  const runtimeEvents = (await readFile(join(home, ".orvlet", "cli", "log", `orvlet-${new Date().toISOString().slice(0, 10)}.jsonl`), "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
  receipt.joinRuntimeEvents = runtimeEvents.filter(event => event.sessionId === joinTarget && event.event === "turn.send_now_join.backgrounded");
  assert.equal(receipt.joinRuntimeEvents.length, 1, "one actual Join, without repeated guide promotion");
  async function readPendingTarget(question) {
    const marker = question ? "PENDING_READ_QUESTION_TARGET_ROW3176" : "PENDING_READ_PERMISSION_TARGET_ROW3176";
    const pendingId = await startListed(marker);
    await call("tasks.open", { taskId: pendingId });
    await until(async () => (await page.locator("body").innerText()).includes(question ? "Which release should receive the pending-read proof?" : "pending-proof.txt"), "actual pending request shown in original target window");
    const mcpPending = await call("tasks.read", { taskId: pendingId });
    assert.match(JSON.stringify(mcpPending.task.pendingContents), question ? /Which release should receive the pending-read proof/ : /pending-proof\.txt/);
    const operation = { marker: `READ_PENDING_${question ? "QUESTION" : "PERMISSION"}_ACTOR_ROW3176`, name: "app_read_task_pending", input: { task_id: pendingId }, callId: `read-pending-${question ? "question" : "permission"}` };
    operations.set(operation.marker, operation);
    const readerId = await startListed(operation.marker);
    await until(() => operation.toolResult, "actual pending contents round-tripped through runtime stdio and Host/window owner");
    assert.match(operation.toolResult, question ? /Which release should receive the pending-read proof/ : /pending-proof\.txt/);
    if (question) assert.match(operation.toolResult, /Stable|Preview/);
    const returned = model.requests.filter(request => JSON.parse(request.text).some(message => message.role === "tool" && message.tool_call_id === `pending-target-${question ? "AskUserQuestion" : "Bash"}`));
    assert.equal(returned.length, 0, "read cannot answer the target request");
    await call("tasks.open", { taskId: pendingId });
    await until(async () => (await page.locator("body").innerText()).includes(question ? "Which release should receive the pending-read proof?" : "pending-proof.txt"), "target request remains pending after content read");
    receipt.pendingReads ??= [];receipt.pendingReads.push({ question, targetId: pendingId, readerId, result: operation.toolResult, mcpContents: mcpPending.task.pendingContents, targetStillPending: true });
    check(`Both MCP and in-app pending ${question ? "question and choices" : "approval action"} contents reach the agent through the read-only live owner route without answering`);
  }
  await readPendingTarget(true);
  await readPendingTarget(false);
  await page.screenshot({ path: join(output, "final-renderer.png") });
} catch (error) {
  receipt.errors.push(error.stack || String(error)); process.exitCode = 1;
  if (desktop) { await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {}); await writeFile(join(output, "renderer-body.txt"), await desktop.page.locator("body").innerText().catch(() => "")); }
} finally {
  if (desktop) { receipt.pageErrors = desktop.pageErrors; receipt.logs = desktop.logs.join(""); receipt.cleanup = "forced exit of the disposable app only, after recording test outcomes"; await desktop.app.evaluate(({ app }) => app.exit(0)).catch(() => {}); await desktop.close(); }
  releaseJoin?.(); model.close(); receipt.finishedAt = new Date().toISOString();
  await writeFile(join(output, "receipt.json"), JSON.stringify(receipt, null, 2)); console.log(JSON.stringify(receipt, null, 2));
}
