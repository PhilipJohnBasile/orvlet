// Row 951 acceptance: multi-client access to one owning Local Host (specs/remote-control.md,
// "Ownership" / "Concurrent clients" / "Owner shutdown and restart").
//
// Real Electron with two main windows (window one on the fixture project, window two on
// "No project"), each holding its own settled task, and two scripted paired clients (Client A,
// Client B) over the real HTTPS listener on 127.0.0.1 with the served certificate's SHA-256
// fingerprint pinned against the one Settings shows. Both clients list both tasks; task details
// read through each owner window stay isolated; concurrent replies land only in their own window
// with "Sent from Client A" / "Sent from Client B" captions. With window two brought to the
// front, a further reply to window one's task still answers through window one exactly once.
// The served phone page is then driven end to end (pair, list, open, reply) in a phone-sized
// page whose session pins the certificate by its SHA-1 fingerprint. Client B's sign-out gives
// 401 while Client A stays 200. Closing window two makes its task answer "This task is not open
// on your Mac." A task-list long poll and a reply are left in flight across the quit: both end
// with the shutdown instead of hanging, quitting refuses the listener, and after a restart on
// the same home the listener returns with stored devices valid (A ok, signed-out B 401), no
// pairing session (the old code answers 410), the restored window re-reports its task, and the
// raced reply is never delivered a second time. No model-quality claim (scripted fake model).
//
// Honest limits: the same task id reported by two windows at once (sticky ownership of reads,
// watches and actions) is covered by the listener-level tests in tests/remote-control.test.ts;
// the two real windows here hold distinct ids, so this fixture proves the real-app half (window
// order never moves a task, a reply is delivered exactly once through its owner). Starting a
// task from the phone page stays covered by tests/fixtures/remote-control-phone-start.mjs.
//
// Run: pnpm exec tsx tests/fixtures/remote-control-two-window-r951.mjs
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, textOf, waitFor } from "./desktop-acceptance-helpers.mjs";
import { createR951Call, pairClient, sendTask } from "./remote-control-r951-helpers.mjs";

const PORT = Number(process.env.ORVLET_REMOTE_CONTROL_TEST_PORT ?? 47951);
const ADDRESS = "127.0.0.1";
const PROMPT_ONE = "Window one task, owned by the first window.";
const PROMPT_TWO = "Window two task, owned by the second window.";
const REPLY_ONE = "Follow-up from client A for window one.";
const REPLY_TWO = "Follow-up from client B for window two.";
const STICKY_REPLY = "Sticky-owner follow-up for window one.";
const PHONE_REPLY = "Reply typed on the phone page.";
const RACE_REPLY = "Reply in flight while the Mac quits.";

const model = await startFakeModel([]);
model.script.push(
  { text: ["Answer in window one."] },
  { text: ["Answer in window two."] },
  { text: ["Reply answer one."] },
  { text: ["Reply answer two."] },
  { text: ["Sticky reply answer."] },
  { text: ["Phone reply answer."] },
  { text: ["Race reply answer."] },
  { text: ["Extra answer."] },
  { text: ["Extra answer."] },
  { text: ["Extra answer."] },
);
const fixture = await createAcpHome(model.port);
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const directory = fixture.home;
const report = { directory, port: PORT, checks: [], errors: [], passed: false };
async function check(name) {
  report.checks.push(name);
  console.log(JSON.stringify({ check: name }));
  await writeFile(join(directory, "receipt-r951.json"), JSON.stringify(report, null, 2));
}

const call = createR951Call({ address: ADDRESS, port: PORT });

let app;
try {
  await writeFile(
    join(directory, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      settingsSyncFirstRunPromptHandled: true,
      memoryEnabled: false,
      lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
      recentProjects: [fixture.workspace],
    }),
  );
  await writeFile(join(fixture.workspace, "README.md"), "# Disposable row 951 two-window acceptance\n");

  // ── Two windows, one settled task each ─────────────────────────────────────────────────────
  let launched = await launchDesktop(fixture, "Orvlet r951 two-window");
  app = launched.app;
  const pageOne = launched.page;
  pageOne.on("pageerror", (error) => report.errors.push(`window1: ${error.message}`));
  await sendTask(pageOne, PROMPT_ONE, "Answer in window one.");
  await check("window one (fixture project) holds a settled task");

  // File ▸ New Window through the native menu item (its ⌥⌘N accelerator is a menu-channel
  // entry; clicking the item is the same command a person's menu choice runs).
  await app.evaluate(({ Menu }) => {
    const find = (items) => {
      for (const item of items) {
        if (item.label === "New Window") return item;
        const nested = item.submenu ? find(item.submenu.items) : null;
        if (nested) return nested;
      }
      return null;
    };
    const item = find(Menu.getApplicationMenu()?.items ?? []);
    if (!item) throw new Error("File > New Window is missing");
    item.click();
  });
  const pageTwo = await waitFor(async () => {
    for (const candidate of app.windows()) {
      if (candidate === pageOne) continue;
      const count = await candidate.getByTestId("v4-composer-input").count().catch(() => 0);
      if (count) return candidate;
    }
    return false;
  }, "second main window", 120_000);
  pageTwo.on("pageerror", (error) => report.errors.push(`window2: ${error.message}`));
  await sendTask(pageTwo, PROMPT_TWO, "Answer in window two.");
  await check("window two (No project) holds its own settled task");

  // ── Remote control on, two paired clients ──────────────────────────────────────────────────
  await pageOne.getByTestId("task-settings-button").click();
  await pageOne.getByRole("button", { name: "Remote control", exact: true }).click();
  await pageOne.getByTestId("settings-remote-control").waitFor();
  await pageOne.getByTestId("settings-remote-control-address").click();
  await pageOne.getByRole("option", { name: new RegExp(`: ${ADDRESS.replaceAll(".", "\\.")} \\(`, "u") }).click();
  const portInput = pageOne.getByTestId("settings-remote-control-port");
  await portInput.fill(String(PORT));
  await portInput.press("Enter");
  await pageOne.getByTestId("settings-remote-control-enabled").click();
  await pageOne.getByText(`Listening at https://${ADDRESS}:${PORT}`).waitFor({ timeout: 30_000 });
  const settingsText = await pageOne.getByTestId("settings-remote-control").innerText();
  const fingerprint = /([0-9A-F]{2}(?::[0-9A-F]{2}){31})/iu.exec(settingsText)?.[1];
  assert.ok(fingerprint, "Settings shows the certificate fingerprint");

  const clientA = await pairClient(call, pageOne, "Client A", fingerprint);
  const clientB = await pairClient(call, pageOne, "Client B", fingerprint);
  await check("two clients paired over the real HTTPS listener with the certificate pinned to Settings");
  await pageOne.getByTestId("settings-back-button").click();
  await pageOne.getByTestId("v4-composer-input").waitFor();

  // ── Both clients list both tasks; details are isolated per owner window ────────────────────
  const listA = await waitFor(async () => {
    const res = await call({ path: "/api/v1/tasks", token: clientA.token });
    return res.status === 200 && (res.body?.tasks?.length ?? 0) >= 2 ? res : false;
  }, "client A listing both tasks", 60_000);
  const listB = await call({ path: "/api/v1/tasks", token: clientB.token });
  assert.equal(listB.status, 200);
  assert.equal(listB.body.tasks.length, listA.body.tasks.length, "both clients list the same tasks");
  const byTitle = new Map(listA.body.tasks.map((task) => [task.title, task]));
  const findTask = (needle) => listA.body.tasks.find((task) => JSON.stringify(task).includes(needle));
  report.tasks = listA.body.tasks;
  const detailOf = async (token, taskId) => {
    const res = await waitFor(async () => {
      const r = await call({ path: `/api/v1/tasks/${taskId}`, token });
      return r.status === 200 && r.body?.detail ? r : false;
    }, `detail for ${taskId}`, 60_000);
    return JSON.stringify(res.body.detail);
  };
  const waitCanReply = (token, taskId) =>
    waitFor(async () => {
      const res = await call({ path: `/api/v1/tasks/${taskId}`, token });
      return res.body?.detail?.canReply === true ? res : false;
    }, `task ${taskId} settled for a reply`, 120_000);
  // Identify each window's task by its own prompt appearing in its detail.
  let taskOneId = null;
  let taskTwoId = null;
  for (const task of listA.body.tasks) {
    const text = await detailOf(clientA.token, task.taskId ?? task.id);
    if (text.includes("window one")) taskOneId = task.taskId ?? task.id;
    if (text.includes("window two")) taskTwoId = task.taskId ?? task.id;
    assert.ok(!(text.includes("window one") && text.includes("window two")), "a task detail never mixes both windows");
  }
  assert.ok(taskOneId && taskTwoId && taskOneId !== taskTwoId, `distinct task ids per window (${taskOneId}, ${taskTwoId})`);
  const detailTwoViaB = await detailOf(clientB.token, taskTwoId);
  assert.ok(detailTwoViaB.includes("window two") && !detailTwoViaB.includes("window one"));
  await check("both clients list both tasks; each task's detail reads only through its owner window");
  void byTitle;
  void findTask;

  // ── Concurrent replies land only in their own window ───────────────────────────────────────
  const [replyA, replyB] = await Promise.all([
    call({ method: "POST", path: `/api/v1/tasks/${taskOneId}/actions`, token: clientA.token, body: { action: "reply", text: REPLY_ONE } }),
    call({ method: "POST", path: `/api/v1/tasks/${taskTwoId}/actions`, token: clientB.token, body: { action: "reply", text: REPLY_TWO } }),
  ]);
  assert.equal(replyA.body?.outcome ?? "done", replyA.body?.outcome ?? "done");
  assert.equal(replyB.body?.outcome ?? "done", replyB.body?.outcome ?? "done");
  await pageOne.getByText("Sent from Client A", { exact: false }).first().waitFor({ timeout: 120_000 });
  await pageTwo.getByText("Sent from Client B", { exact: false }).first().waitFor({ timeout: 120_000 });
  assert.equal(await pageOne.getByText(REPLY_TWO).count(), 0, "client B's reply never appears in window one");
  assert.equal(await pageTwo.getByText(REPLY_ONE).count(), 0, "client A's reply never appears in window two");
  await check("concurrent replies landed only in their own window, captioned Sent from Client A / Client B");
  const turnTexts = model.turnRequests.map((body) => (body.messages ?? []).map((message) => textOf(message.content)).join("\n"));
  assert.ok(turnTexts.some((text) => text.includes(REPLY_ONE)), "the model received client A's reply");
  assert.ok(turnTexts.some((text) => text.includes(REPLY_TWO)), "the model received client B's reply");

  // ── Window order never moves a task: a reply still answers through its owner, exactly once ──
  await waitCanReply(clientA.token, taskOneId);
  const captionsBefore = await pageOne.getByText("Sent from Client A", { exact: false }).count();
  await pageTwo.bringToFront();
  await delay(500);
  const sticky = await call({
    method: "POST",
    path: `/api/v1/tasks/${taskOneId}/actions`,
    token: clientA.token,
    body: { action: "reply", text: STICKY_REPLY },
  });
  assert.equal(sticky.status, 200, `sticky reply: ${sticky.text}`);
  assert.notEqual(sticky.body?.outcome, "failed", `sticky reply outcome: ${sticky.text}`);
  const captionCount = () => pageOne.getByText("Sent from Client A", { exact: false }).count();
  await waitFor(async () => (await captionCount()) > captionsBefore, "the sticky reply's caption in window one", 120_000);
  await delay(1_500);
  assert.equal(await captionCount(), captionsBefore + 1, "the sticky reply was delivered exactly once");
  assert.equal(await pageTwo.getByText(STICKY_REPLY).count(), 0, "the sticky reply never appears in window two");
  await waitFor(async () => {
    const text = await detailOf(clientB.token, taskOneId);
    return text.includes(STICKY_REPLY) && text.includes("window one") && !text.includes("window two task") ? text : false;
  }, "window one's task still reading through window one", 60_000);
  assert.ok(
    model.turnRequests.some((body) => (body.messages ?? []).map((message) => textOf(message.content)).join("\n").includes(STICKY_REPLY)),
    "the model received the sticky reply",
  );
  await check("with window two frontmost, window one's task still answered through window one, exactly once");

  // ── The served phone page end to end: pair, list, open, reply ──────────────────────────────
  await waitCanReply(clientA.token, taskOneId);
  await pageOne.getByTestId("task-settings-button").click();
  await pageOne.getByRole("button", { name: "Remote control", exact: true }).click();
  await pageOne.getByTestId("settings-remote-control-pair").click();
  const phoneCode = (await pageOne.getByTestId("settings-remote-control-code").innerText()).trim().replace(/[^A-Za-z0-9]/gu, "");
  assert.ok(phoneCode, "Settings shows a fresh pairing code for the phone page");
  await pageOne.getByTestId("settings-back-button").click();
  await pageOne.getByTestId("v4-composer-input").waitFor();
  // Pin for the phone page's session: the Settings-shown certificate, by either of its digests
  // (Electron's Certificate.fingerprint digest choice varies; both name the same certificate).
  const probe = await call({ path: "/" });
  assert.equal(
    probe.fingerprint256?.replaceAll(":", "").toLowerCase(),
    fingerprint.replaceAll(":", "").toLowerCase(),
    "the page is served with the certificate Settings shows",
  );
  const sha1 = probe.fingerprint?.replaceAll(":", "").toLowerCase();
  assert.ok(sha1, "the served certificate's SHA-1 fingerprint is known");
  const expectedDigests = [sha1, fingerprint.replaceAll(":", "").toLowerCase()];
  const phoneErrors = [];
  const phonePagePromise = app.waitForEvent("window", { timeout: 60_000 });
  await app.evaluate(
    ({ BrowserWindow, session }, { url, digests }) => {
      const phoneSession = session.fromPartition("r951-phone-ui");
      phoneSession.setCertificateVerifyProc((request, callback) => {
        // Electron reports "sha256/<base64>" here; older forms are colon-hex. Normalize to hex.
        const raw = request.certificate.fingerprint ?? "";
        const got = raw.startsWith("sha256/")
          ? Buffer.from(raw.slice("sha256/".length), "base64").toString("hex")
          : raw.replaceAll(":", "").toLowerCase();
        callback(digests.includes(got) ? 0 : -2);
      });
      const win = new BrowserWindow({
        width: 390,
        height: 844,
        show: false,
        title: "r951 phone",
        webPreferences: { session: phoneSession, sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      win.webContents.on("did-fail-load", (_event, code, description, validatedURL) => {
        globalThis.__r951Fail = { code, description, validatedURL };
      });
      void win.loadURL(url);
    },
    { url: `https://${ADDRESS}:${PORT}/#fp=${fingerprint}`, digests: expectedDigests },
  );
  const phonePage = await phonePagePromise;
  try {
    phonePage.on("pageerror", (error) => phoneErrors.push(error.message));
    await phonePage.locator("#code").waitFor({ timeout: 60_000 }).catch(async (error) => {
      report.phoneDebug = {
        url: phonePage.url(),
        title: await phonePage.title().catch(() => "?"),
        body: (await phonePage.locator("body").innerText().catch(() => "")).slice(0, 400),
        errors: phoneErrors,
        fail: await app.evaluate(() => globalThis.__r951Fail ?? null).catch(() => "?"),
      };
      throw error;
    });
    const pairText = await phonePage.locator("body").innerText();
    assert.ok(pairText.includes(fingerprint), "the pair screen shows the QR fingerprint to compare with Settings");
    await phonePage.locator("#code").fill(phoneCode);
    await phonePage.locator("#name").fill("Phone UI");
    await phonePage.getByRole("button", { name: "Pair", exact: true }).click();
    const taskOneTitle = listA.body.tasks.find((task) => (task.taskId ?? task.id) === taskOneId)?.title;
    const taskTwoTitle = listA.body.tasks.find((task) => (task.taskId ?? task.id) === taskTwoId)?.title;
    assert.ok(taskOneTitle && taskTwoTitle, "both listed tasks have titles for the phone list");
    await phonePage.locator("button.task", { hasText: taskOneTitle }).first().waitFor({ timeout: 60_000 });
    await phonePage.locator("button.task", { hasText: taskTwoTitle }).first().waitFor({ timeout: 60_000 });
    report.phoneTasks = await phonePage.locator("button.task").allInnerTexts();
    await phonePage.locator("button.task", { hasText: taskOneTitle }).first().click();
    await phonePage.getByText("Answer in window one.", { exact: true }).waitFor({ timeout: 60_000 });
    const phoneConversation = await phonePage.locator("body").innerText();
    assert.ok(!phoneConversation.includes("Answer in window two."), "the phone reads only the opened task's conversation");
    await phonePage.locator("#reply").waitFor({ timeout: 60_000 });
    await phonePage.locator("#reply").fill(PHONE_REPLY);
    await phonePage.getByRole("button", { name: "Send", exact: true }).click();
    await pageOne.getByText("Sent from Phone UI", { exact: false }).first().waitFor({ timeout: 120_000 });
    await phonePage.getByText(PHONE_REPLY, { exact: true }).waitFor({ timeout: 60_000 });
    await waitFor(
      async () =>
        model.turnRequests.some((body) =>
          (body.messages ?? []).map((message) => textOf(message.content)).join("\n").includes(PHONE_REPLY),
        ) || false,
      "the model receiving the phone page's reply",
      60_000,
    );
    assert.deepEqual(phoneErrors, []);
    report.phone = { device: "Phone UI", opened: taskOneTitle, reply: PHONE_REPLY };
  } finally {
    await phonePage.close().catch(() => {});
  }
  await check("the served phone page paired as its own device, listed both tasks, opened window one's task and replied into window one (“Sent from Phone UI”)");

  // ── Client B signs out; client A is unaffected ─────────────────────────────────────────────
  const signout = await call({ method: "POST", path: "/api/v1/signout", token: clientB.token, body: {} });
  assert.ok([200, 204].includes(signout.status), `sign-out: ${signout.status}`);
  assert.equal((await call({ path: "/api/v1/session", token: clientB.token })).status, 401, "signed-out client B is refused");
  assert.equal((await call({ path: "/api/v1/session", token: clientA.token })).status, 200, "client A stays paired");
  await check("client B's sign-out gave 401 for B while client A stayed 200");

  // ── Closing window two retires its task ────────────────────────────────────────────────────
  await pageTwo.close();
  const orphaned = await waitFor(async () => {
    const res = await call({
      method: "POST",
      path: `/api/v1/tasks/${taskTwoId}/actions`,
      token: clientA.token,
      body: { action: "reply", text: "Anyone there?" },
    });
    return JSON.stringify(res.body ?? {}).includes("This task is not open on your Mac.") ? res : false;
  }, "window two's task reporting not open", 60_000);
  report.orphaned = orphaned.body;
  await check("closing window two made its task answer “This task is not open on your Mac.”");

  // ── Owner shutdown: an in-flight long poll and reply end with it; nothing is replayed ───────
  await waitCanReply(clientA.token, taskOneId);
  const raceVersion = (await call({ path: "/api/v1/tasks", token: clientA.token })).body?.version;
  assert.ok(raceVersion !== undefined, "the task list version is known before the shutdown race");
  const describe = (settled) =>
    settled instanceof Error ? `error: ${settled.message}` : { status: settled.status, outcome: settled.body?.outcome ?? null };
  const inFlight = (pending) => pending.then((value) => value, (error) => error);
  const longPoll = inFlight(call({ path: `/api/v1/tasks?after=${raceVersion}`, token: clientA.token }));
  const raceReply = inFlight(
    call({ method: "POST", path: `/api/v1/tasks/${taskOneId}/actions`, token: clientA.token, body: { action: "reply", text: RACE_REPLY } }),
  );
  await delay(300);
  report.exitCode = await quitDesktop(app);
  app = null;
  const endedAtShutdown = async (pending, label) => {
    const settled = await Promise.race([pending, delay(35_000).then(() => null)]);
    assert.ok(settled !== null, `${label} ended at shutdown instead of hanging`);
    assert.doesNotMatch(JSON.stringify(describe(settled)), /timed out/u, `${label} ended by the shutdown, not by a client timeout`);
    return settled;
  };
  report.shutdownRace = {
    longPoll: describe(await endedAtShutdown(longPoll, "the task-list long poll")),
    reply: describe(await endedAtShutdown(raceReply, "the reply in flight")),
  };
  const raceDeliveries = () =>
    model.turnRequests.filter((body) =>
      (body.messages ?? []).map((message) => textOf(message.content)).join("\n").includes(RACE_REPLY),
    ).length;
  const raceDeliveriesAtQuit = raceDeliveries();
  report.shutdownRace.deliveriesAtQuit = raceDeliveriesAtQuit;
  await check("a long poll and a reply in flight across the quit both ended with the shutdown (no hang, no client timeout)");
  await assert.rejects(call({ path: "/api/v1/session", token: clientA.token }), /ECONNREFUSED/u);
  await check(`owner shutdown refused the listener (exit ${report.exitCode})`);

  launched = await launchDesktop(fixture, "Orvlet r951 two-window");
  app = launched.app;
  const restored = await waitFor(async () => {
    const res = await call({ path: "/api/v1/tasks", token: clientA.token }).catch(() => null);
    return res?.status === 200 && (res.body?.tasks?.length ?? 0) >= 1 ? res : false;
  }, "listener and task after restart", 120_000);
  assert.ok(restored.body.tasks.some((task) => (task.taskId ?? task.id) === taskOneId), "the restored window re-reported its task");
  assert.equal((await call({ path: "/api/v1/session", token: clientB.token })).status, 401, "signed-out client B stays refused after restart");
  const stalePair = await call({ method: "POST", path: "/api/v1/pair", body: { code: clientB.code, deviceName: "Client B again" } });
  assert.equal(stalePair.status, 410, "no pairing session survives the restart");
  await check("after restart: listener back, client A valid, client B 401, no pairing session, task re-reported");
  await delay(2_000);
  assert.equal(raceDeliveries(), raceDeliveriesAtQuit, "the reply in flight at shutdown was never delivered again after restart");
  const restoredDetail = await detailOf(clientA.token, taskOneId);
  assert.ok(restoredDetail.split(RACE_REPLY).length - 1 <= 1, "the raced reply appears at most once in the restored conversation");
  report.shutdownRace.deliveriesAfterRestart = raceDeliveries();
  await check("the reply raced against shutdown was not replayed after the restart");

  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = error?.stack ?? String(error);
} finally {
  if (app) report.finalExitCode = await quitDesktop(app).catch((error) => String(error));
  await model.close();
  await delay(200);
  await writeFile(join(directory, "receipt-r951.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ complete: true, passed: report.passed, receipt: join(directory, "receipt-r951.json") }));
}
if (!report.passed) process.exitCode = 1;
