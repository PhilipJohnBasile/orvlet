// Mac side of the "start a task from a paired phone" acceptance (specs/remote-control.md, "Starting
// tasks from a paired device"). It launches the source desktop on a disposable home (mock keychain),
// turns remote control on through Settings for ORVLET_REMOTE_CONTROL_TEST_ADDRESS (default "This Mac
// only", 127.0.0.1), allows the fixture project, opens pairing and writes the address, fingerprint
// and code to phone-session.json. Then either a person's phone browser, or (with
// ORVLET_PHONE_SIMULATOR=1) Mobile Safari in a disposable iOS Simulator device driven by safaridriver
// (remote-control-phone-simulator.mjs, at ORVLET_REMOTE_CONTROL_TEST_ADDRESS, e.g. this Mac's Wi-Fi
// address; real touches and on-screen keyboard taps when ORVLET_PHONE_SIMULATOR_IDB names the idb
// client), or (with ORVLET_PHONE_BROWSER_EXECUTABLE) a separate Chromium emulating an iPhone on
// 127.0.0.1 (remote-control-phone-browser.mjs), pairs and starts a task; the fixture itself never
// calls the phone API. With ORVLET_REMOTE_CONTROL_LAN_PROBE_COLIMA=<colima profile> a separate
// Linux VM on this Mac's virtual network (another host with its own network stack) also opens the
// page at that address with the certificate's key pinned, and checks the wrong-host refusal and an
// unpaired API call (401). The scripted model's first answer is a Write tool call, so the task must stop for
// approval. A second project ("private-project") is open in the same window and never allowed: the
// phone must not be offered it. The fixture checks the task's mode on the Mac is "Ask before changes", that the approval
// panel appears and nothing is written until it is answered on the Mac, then the notice, the
// "Started from" caption, the provider request and the activity entries. No model-quality claim.
// Run: pnpm exec tsx scripts/verify-remote-control-phone-start.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, textOf, waitFor } from "./desktop-acceptance-helpers.mjs";
import { startTaskFromPhoneBrowser } from "./remote-control-phone-browser.mjs";
import { leafCertificate, startTaskFromPhoneSimulator } from "./remote-control-phone-simulator.mjs";

const PORT = Number(process.env.ORVLET_REMOTE_CONTROL_TEST_PORT ?? 47931);
// This Mac only by default; a person's phone needs one of this Mac's local network addresses.
const ADDRESS = process.env.ORVLET_REMOTE_CONTROL_TEST_ADDRESS ?? "127.0.0.1";
const PHONE_ANSWER = "Phone-started task answer.";
const PHONE_PROMPT = "Summarize the README of this project (started from the phone).";
// Optional: drive the phone page with a separate Chromium emulating an iPhone instead of a person.
const phoneBrowser = process.env.ORVLET_PHONE_BROWSER_EXECUTABLE;
// Optional: Mobile Safari in a disposable iOS Simulator device instead (real WebKit on iOS).
const phoneSimulator = process.env.ORVLET_PHONE_SIMULATOR === "1";
const lanProbeProfile = process.env.ORVLET_REMOTE_CONTROL_LAN_PROBE_COLIMA;
assert.ok(!(phoneBrowser && phoneSimulator), "choose one phone driver");
assert.ok(!phoneBrowser || ADDRESS === "127.0.0.1", "the Chromium phone driver only opens 127.0.0.1");
const automatedPhone = Boolean(phoneBrowser || phoneSimulator);
// The fixture home replaces HOME below; colima, simctl and safaridriver need the user's own.
const hostEnv = { ...process.env };
const model = await startFakeModel([]);
const fixture = await createAcpHome(model.port);
const notePath = join(fixture.workspace, "phone-note.md");
// A second project, open in the same window but never allowed: the phone must not be offered it.
const ALLOWED_PROJECT = "project";
const NOT_ALLOWED_PROJECT = "private-project";
const privateProject = join(fixture.home, NOT_ALLOWED_PROJECT);
model.script.push(
  { toolCall: { id: "phone_write", name: "Write", arguments: { file_path: notePath, content: "written after approval on the Mac\n" } } },
  { text: [PHONE_ANSWER] },
);
const directory = fixture.home;
// Playwright owns the debugging port; the development default 9229 may be taken by another process.
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const sessionFile = join(directory, "phone-session.json");
const doneFile = join(directory, "phone-done");
const report = { directory, sessionFile, doneFile, port: PORT, checks: [], errors: [], passed: false };
let app, page;
const exists = (path) => access(path).then(() => true, () => false);
async function check(name) {
  report.checks.push(name);
  console.log(JSON.stringify({ check: name }));
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
}
const bodyText = (body) => (body.messages ?? []).map((message) => textOf(message.content)).join("\n");

try {
  await writeFile(
    join(directory, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      settingsSyncFirstRunPromptHandled: true,
      memoryEnabled: false,
      lastWorkspaceSession: [
        { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
        { kind: "local", workspacePath: privateProject, workspacePurpose: "project" },
      ],
      recentProjects: [fixture.workspace, privateProject],
    }),
  );
  await writeFile(join(fixture.workspace, "README.md"), "# Disposable remote-control start acceptance\n");
  await mkdir(privateProject, { recursive: true });
  await writeFile(join(privateProject, "README.md"), "# Open on the Mac, never allowed for paired devices\n");
  ({ app, page } = await launchDesktop(fixture, "Orvlet remote start"));
  page.on("pageerror", (error) => report.errors.push(error.message));

  await page.getByTestId("app-menu-trigger").click();
  await page.getByTestId("remote-sheet-open").click();
  await page.getByTestId("remote-sheet-tab-remote").click();
  await page.getByTestId("settings-remote-control").waitFor();
  await page.getByTestId("settings-remote-control-address").click();
  await page.getByRole("option", { name: new RegExp(`: ${ADDRESS.replaceAll(".", "\\.")} \\(`, "u") }).click();
  const port = page.getByTestId("settings-remote-control-port");
  await port.fill(String(PORT));
  await port.press("Enter");
  await page.getByTestId("settings-remote-control-enabled").click();
  await page.getByText(`Listening at https://${ADDRESS}:${PORT}`).waitFor({ timeout: 30_000 });
  const projectSwitch = page.getByTestId(`settings-remote-control-start-${ALLOWED_PROJECT}`);
  const privateSwitch = page.getByTestId(`settings-remote-control-start-${NOT_ALLOWED_PROJECT}`);
  await projectSwitch.waitFor();
  await privateSwitch.waitFor();
  assert.equal(await projectSwitch.getAttribute("aria-checked"), "false", "no project allows new tasks by default");
  assert.equal(await privateSwitch.getAttribute("aria-checked"), "false", "no project allows new tasks by default");
  await projectSwitch.click();
  await waitFor(async () => (await projectSwitch.getAttribute("aria-checked")) === "true", "project allowed");
  assert.equal(await privateSwitch.getAttribute("aria-checked"), "false", "the second open project stays not allowed");
  await page.getByTestId("settings-remote-control-pair").click();
  const code = (await page.getByTestId("settings-remote-control-code").innerText()).trim();
  const settingsText = await page.getByTestId("settings-remote-control").innerText();
  const fingerprint = /([0-9A-F]{2}(?::[0-9A-F]{2}){31})/iu.exec(settingsText)?.[1] ?? null;
  assert.ok(fingerprint, "Settings shows the certificate fingerprint");
  await page.screenshot({ path: join(directory, "mac-pairing.png") });
  const session = { url: `https://${ADDRESS}:${PORT}/`, code, fingerprint, doneFile };
  await writeFile(sessionFile, JSON.stringify(session, null, 2));
  console.log(JSON.stringify({ phone: session }));
  await check(`Settings turned remote control on for ${ADDRESS}, allowed "${ALLOWED_PROJECT}" (off by default) but not "${NOT_ALLOWED_PROJECT}", which is open in the same window, and opened pairing`);
  await page.keyboard.press("Escape");
  await page.getByTestId("remote-sheet").waitFor({ state: "hidden", timeout: 15_000 }).catch(() => {});
  await page.getByTestId("v4-composer-input").waitFor();

  if (lanProbeProfile) {
    // Another host on a local network: a Linux VM on this Mac's virtual bridge (colima with
    // --network-address). curl leaves through the VM's bridged interface (col0), not the user-mode
    // network that a host-side proxy process would carry, so the Mac receives an incoming
    // connection. It pins the certificate's public key, so it fails unless the served key is the
    // one Settings showed.
    const served = await leafCertificate(ADDRESS, PORT);
    const spki = createHash("sha256").update(served.publicKey.export({ type: "spki", format: "der" })).digest("base64");
    const target = `https://${ADDRESS}:${PORT}`;
    const vmInterface = process.env.ORVLET_REMOTE_CONTROL_LAN_PROBE_INTERFACE ?? "col0";
    const curl = `curl -sS -k --max-time 15 --interface ${vmInterface} --pinnedpubkey 'sha256//${spki}'`;
    const script = [
      `${curl} -o /dev/null -w 'page %{http_code} from %{local_ip} to %{remote_ip}\\n' ${target}/`,
      `${curl} -o /dev/null -w 'wrong-host %{http_code}\\n' -H 'Host: attacker.example' ${target}/`,
      `${curl} -o /dev/null -w 'unpaired-api %{http_code}\\n' ${target}/api/v1/session`,
      `curl -sS -k --max-time 15 --interface ${vmInterface} --pinnedpubkey 'sha256//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' -o /dev/null ${target}/ 2>/dev/null && echo 'wrong-pin accepted' || echo 'wrong-pin refused'`,
    ].join("; ");
    const { stdout } = await promisify(execFile)("colima", ["ssh", "-p", lanProbeProfile, "--", "sh", "-c", script], { timeout: 120_000, env: hostEnv });
    const lines = stdout.trim().split("\n");
    report.lanProbe = { profile: lanProbeProfile, vmInterface, lines };
    const pageLine = /^page 200 from (\S+) to (\S+)$/u.exec(lines[0] ?? "");
    assert.ok(pageLine, `the VM loaded the page: ${lines[0]}`);
    assert.equal(pageLine[2], ADDRESS);
    assert.notEqual(pageLine[1], ADDRESS, "the VM is a different host");
    assert.deepEqual(lines.slice(1), ["wrong-host 421", "unpaired-api 401", "wrong-pin refused"]);
    await check(`A separate host (colima VM ${pageLine[1]} on ${vmInterface}) reached the listener at ${ADDRESS}:${PORT} with the key pinned: page 200, wrong Host 421, unpaired API 401, wrong pin refused`);
  }

  // The phone run waits for the task's answer, which needs the approval below: run it alongside.
  let phonePending;
  const pendingSeen = new Promise((resolve) => (phonePending = resolve));
  const phoneRun = phoneSimulator
    ? startTaskFromPhoneSimulator({ address: ADDRESS, port: PORT, code, settingsFingerprint: fingerprint, prompt: PHONE_PROMPT, answer: PHONE_ANSWER, directory, deviceType: process.env.ORVLET_PHONE_SIMULATOR_DEVICE_TYPE, onPending: phonePending, hostEnv, allowedProjects: [ALLOWED_PROJECT], notAllowedProjects: [NOT_ALLOWED_PROJECT] })
    : phoneBrowser
      ? startTaskFromPhoneBrowser({ executablePath: phoneBrowser, port: PORT, code, settingsFingerprint: fingerprint, prompt: PHONE_PROMPT, answer: PHONE_ANSWER, directory })
      : null;
  // An automated phone that fails ends the run at once instead of waiting for a person.
  let phoneFailure;
  phoneRun?.catch((error) => {
    phoneFailure = error;
    report.phoneFailure = error?.stack ?? String(error);
  });

  // The phone pairs and starts a task. Nothing below talks to the phone API.
  await waitFor(() => {
    if (phoneFailure && model.turnRequests.length === 0) throw phoneFailure;
    return model.turnRequests.length >= 1;
  }, "a task started from the paired phone", 20 * 60_000);
  const body = model.turnRequests[0];
  report.phoneRequest = { userText: bodyText(body).slice(-400) };
  if (automatedPhone) assert.ok(bodyText(body).includes(PHONE_PROMPT), "the provider received the phone's prompt");
  await page.getByText(/ started a task in project\./u).first().waitFor({ timeout: 30_000 });
  report.notice = await page.getByText(/ started a task in project\./u).first().innerText();
  await check(`The Mac shows the notice: ${report.notice}`);
  // The notice does not switch tasks; open the newest task from the list.
  await page.locator("[data-task-item-key]").first().click();
  await page.getByText(/^Started from /u).first().waitFor({ timeout: 30_000 });
  report.caption = await page.getByText(/^Started from /u).first().innerText();
  const panel = page.getByTestId("permission-panel");
  await panel.waitFor({ timeout: 60_000 });
  report.approvalPanel = (await panel.innerText()).split("\n").slice(0, 8);
  // The row asks for per-command approval on the Mac (Allow once or Always allow), not on the phone.
  const optionKinds = await panel
    .locator("[data-permission-option-kind]")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-permission-option-kind")));
  assert.ok(optionKinds.includes("allowOnce"), `the Mac panel offers Allow once: ${optionKinds.join(", ")}`);
  assert.ok(optionKinds.includes("allowAlways"), `the Mac panel offers Always allow: ${optionKinds.join(", ")}`);
  await check("On the Mac the Write approval offers Allow once and Always allow; the phone only gets approve-once/deny");
  await delay(1_000);
  assert.equal(await exists(notePath), false, "nothing is written before the approval is answered");
  assert.equal(model.turnRequests.length, 1, "the task waits for the approval");
  await page.screenshot({ path: join(directory, "mac-approval.png") });
  await check("On the Mac the phone-started task's Write stops for approval; nothing is written yet");
  if (phoneSimulator) {
    // Answer on the Mac only once the phone has shown the pending approval (or its run failed).
    await Promise.race([pendingSeen, phoneRun.then(() => undefined, () => undefined), delay(120_000)]);
    assert.equal(await exists(notePath), false, "still nothing written while the phone shows the approval");
  }
  assert.equal(await approveOnceIfAsked(page), true, "the approval is answered on the Mac");
  await page.getByText(PHONE_ANSWER, { exact: true }).first().waitFor({ timeout: 60_000 });
  assert.equal(await readFile(notePath, "utf8"), "written after approval on the Mac\n");
  // The composer is back after the approval. The mode control's accessible name always carries the
  // task's current mode, even when only its icon is shown.
  report.modeLabel = await page.getByTestId("chat-mode-select-trigger").getAttribute("aria-label");
  assert.match(report.modeLabel ?? "", /Ask before changes/u, "a phone-started task runs in Ask before changes");
  await page.screenshot({ path: join(directory, "mac-started-task.png") });
  await check(`The task's mode on the Mac is "${report.modeLabel}"`);
  await check(`Allow once on the Mac lets the Write run; the task shows the phone's prompt, the answer and "${report.caption}"`);
  if (phoneRun && phoneSimulator) {
    report.phone = await phoneRun;
    const phone = report.phone;
    await check(`Mobile Safari (${phone.browser}) refused the page for its certificate first (${phone.untrustedRefusal})`);
    if (phone.input === "hid") {
      await check(`With real touches and the on-screen keyboard and no automation session: the phone showed the certificate's SHA-256 ${phone.certificateShownOnPhone}, equal to Settings; the warning was accepted (visit this website → Visit Website); the code was typed key by key and Pair tapped`);
    } else {
      await check(`Through WebDriver DOM events (no touch, no on-screen keyboard): exactly the certificate matching Settings was trusted and the code entered`);
    }
    await check(`The phone opened ${phone.url.split("#")[0]}, was offered exactly [${phone.projects.join(", ")}] and not "${NOT_ALLOWED_PROJECT}" (open on the Mac, not allowed), saw "${phone.modeLine}", started the task, saw it wait for approval ("${phone.pendingOnPhone}") and then its answer`);
    if (phone.apiProbe) {
      await check(`From Safari with the device's token, the phone API listed only [${phone.apiProbe.options.body.projects.map((project) => project.name).join(", ")}] without paths, refused a project outside the allowlist ("${phone.apiProbe.unknown.body.message}") and rejected a start naming a folder (${phone.apiProbe.withPath.status})`);
    }
  } else if (phoneRun) {
    report.phone = await phoneRun;
    await check(`A phone-sized browser pinned the certificate, paired with the code, saw only the allowed project (${report.phone.projects.join(", ")}) and "${report.phone.modeLine}", started the task, saw it wait for approval ("${report.phone.pendingOnPhone}") and then its answer`);
  }

  await page.getByTestId("app-menu-trigger").click();
  await page.getByTestId("remote-sheet-open").click();
  await page.getByTestId("remote-sheet-tab-remote").click();
  const activity = await page.getByTestId("settings-remote-control-activity").innerText();
  report.activity = activity.split("\n").slice(0, 12);
  assert.match(activity, /Started a task in “project”/u);
  if (report.phone?.apiProbe) assert.match(activity, /Started a task \(refused\)/u, "the refused start outside the allowlist is recorded");
  assert.match(activity, /Paired/u);
  await page.screenshot({ path: join(directory, "mac-activity.png") });
  await check("Settings → Remote control → Recent remote activity records the start");

  // Keep the listener up until the phone side is recorded.
  if (!automatedPhone) {
    console.log(JSON.stringify({ waiting: doneFile }));
    await waitFor(() => exists(doneFile), "phone side recorded", 20 * 60_000);
  }
  const remoteState = JSON.parse(await readFile(join(directory, ".orvlet/v2/remote-control.json"), "utf8"));
  report.storedFileKeys = Object.keys(remoteState);
  const storedText = JSON.stringify(remoteState);
  // Settings shows the code as XXXX-XXXX; neither that form nor the bare characters are stored.
  for (const form of new Set([code, code.replace(/[^A-Za-z0-9]/gu, "")])) assert.ok(!storedText.includes(form), "the pairing code is not stored");
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  if (page && !page.isClosed()) await page.screenshot({ path: join(directory, "failure.png") }).catch(() => {});
} finally {
  if (app) report.exitCode = await quitDesktop(app).catch((error) => String(error));
  await model.close();
  await delay(200);
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ complete: true, passed: report.passed, receipt: join(directory, "receipt.json") }));
}
if (!report.passed) process.exitCode = 1;
