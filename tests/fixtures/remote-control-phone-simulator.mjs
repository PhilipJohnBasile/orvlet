// An iPhone in the iOS Simulator for remote-control-phone-start.mjs: real Mobile Safari (WebKit on the
// simulator's iOS runtime) opens the page Main serves at the address chosen in Settings (for example
// this Mac's Wi-Fi address) and does what the person does.
//
// Input (specs/remote-control.md, "Acceptance"):
// - "hid" (the default when ORVLET_PHONE_SIMULATOR_IDB names the idb client): a person's path with
//   real touches and the on-screen keyboard, and no automation session at all. The URL is opened as
//   a link (`simctl openurl`); idb_companion (Homebrew facebook/fb) injects HID touch events into
//   the disposable device, like a finger. Safari shows its certificate warning; the run taps Show
//   Details → view the certificate → More Details, reads the SHA-256 that iOS shows and compares it
//   with the fingerprint in Settings, closes the sheet, taps "visit this website" → Visit Website,
//   taps the code field and types the code key by key on the on-screen keyboard (shift, numbers and
//   symbols panes included), taps Pair, New task, opens the Project menu and reads its choices,
//   types the prompt on the on-screen keyboard and taps Start task. Positions and page text come
//   from the device's accessibility tree; every web target is checked with a point lookup before it
//   is tapped. With no WebDriver session, Safari takes ordinary user input and nothing can set a
//   field's value or click a control by script.
// - "dom": macOS's own safaridriver opens and reads the page and operates its controls through DOM
//   events (a button's click(), a field's value with an input event), for a Mac without idb. Under a
//   WebDriver session Safari refuses user input ("Safari is Running an Automated Test"), and on the
//   iOS 27 simulator WebDriver typing does not reach the page, so touch and the on-screen keyboard
//   are not exercised; the certificate is then trusted by adding exactly it to the disposable
//   device's trust store (`simctl keychain add-root-cert`). This mode also calls the phone API from
//   Safari with the device's token to check what it offers and refuses.
//
// It creates its own disposable simulator device and deletes it afterwards; it never touches the
// user's simulators, and the Mac's keychain is not used. This is a simulator, not a physical phone:
// the radio, the phone's own network stack and iOS's Local Network privacy (which the simulator does
// not implement) are not exercised.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "node:tls";
import { promisify } from "node:util";
import { classifyUntrustedLoad, projectListProblems } from "./remote-control-phone-checks.mjs";
import { freePort, personOnPhone, SimulatorHid, waitPort } from "./remote-control-phone-simulator-hid.mjs";

const run = promisify(execFile);
const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";

export function leafCertificate(host, port) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, servername: "localhost", rejectUnauthorized: false }, () => {
      const raw = socket.getPeerCertificate(false).raw;
      socket.end();
      resolve(new X509Certificate(raw));
    });
    socket.once("error", reject);
  });
}

// The user's own environment (HOME): simulator devices, safaridriver and idb live in the user's account.
let hostEnvironment = process.env;
async function simctl(args, timeout = 120_000) {
  const { stdout } = await run("xcrun", ["simctl", ...args], { timeout, maxBuffer: 16 * 1024 * 1024, env: hostEnvironment });
  return stdout.trim();
}

async function newestIosRuntime() {
  const { runtimes } = JSON.parse(await simctl(["list", "runtimes", "--json"]));
  const ios = runtimes.filter((runtime) => runtime.isAvailable && runtime.platform === "iOS");
  assert.ok(ios.length > 0, "an iOS simulator runtime is installed");
  ios.sort((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true }));
  return ios.at(-1);
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

class WebDriver {
  constructor(port) {
    this.base = `http://127.0.0.1:${port}`;
  }
  async call(method, path, body, timeoutMs = 120_000) {
    const init = { method, signal: AbortSignal.timeout(timeoutMs) };
    if (body !== undefined) Object.assign(init, { headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const response = await fetch(`${this.base}${path}`, init);
    const json = await response.json();
    if (!response.ok) {
      const error = new Error(`WebDriver ${method} ${path}: ${json.value?.error ?? response.status}: ${json.value?.message ?? ""}`);
      error.webdriver = json.value?.error;
      error.webdriverMessage = json.value?.message ?? "";
      throw error;
    }
    return json.value;
  }
  async start(capabilities) {
    const value = await this.call("POST", "/session", { capabilities: { alwaysMatch: capabilities } }, 180_000);
    this.session = `/session/${value.sessionId}`;
    return value.capabilities;
  }
  go(url) {
    return this.call("POST", `${this.session}/url`, { url });
  }
  script(source, args = []) {
    return this.call("POST", `${this.session}/execute/sync`, { script: source, args });
  }
  asyncScript(source, args = []) {
    return this.call("POST", `${this.session}/execute/async`, { script: source, args });
  }
  async find(using, value) {
    const found = await this.call("POST", `${this.session}/element`, { using, value });
    return found[ELEMENT];
  }
  async waitFind(using, value, label, timeoutMs = 30_000) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      try {
        return await this.find(using, value);
      } catch (error) {
        if (error.webdriver !== "no such element" || Date.now() > until) throw new Error(`${label}: ${error.message}`);
      }
      await delay(250);
    }
  }
  click(element) {
    return this.script("arguments[0].click();", [{ [ELEMENT]: element }]);
  }
  type(element, text) {
    return this.script(
      "const field = arguments[0]; field.focus();" +
        " const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set;" +
        " setter.call(field, arguments[1]);" +
        " field.dispatchEvent(new Event('input', { bubbles: true })); field.dispatchEvent(new Event('change', { bubbles: true }));",
      [{ [ELEMENT]: element }, text],
    );
  }
  bodyText() {
    return this.script("return document.body ? document.body.innerText : '';");
  }
  async waitText(pattern, label, timeoutMs = 90_000) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const text = await this.bodyText();
      const match = pattern.exec(text);
      if (match) return { text, match: match[0] };
      if (Date.now() > until) throw new Error(`${label}: not shown within ${timeoutMs} ms. Page: ${text.slice(0, 400)}`);
      await delay(500);
    }
  }
  async end() {
    if (this.session) await this.call("DELETE", this.session, undefined, 30_000).catch(() => undefined);
    this.session = undefined;
  }
}

export async function startTaskFromPhoneSimulator({
  address,
  port,
  code,
  settingsFingerprint,
  prompt,
  answer,
  directory,
  deviceType = "iPhone 17",
  onPending,
  hostEnv = process.env,
  allowedProjects = [],
  notAllowedProjects = [],
  idb = hostEnv.ORVLET_PHONE_SIMULATOR_IDB,
  idbCompanion = hostEnv.ORVLET_PHONE_SIMULATOR_IDB_COMPANION ?? "idb_companion",
  input = hostEnv.ORVLET_PHONE_SIMULATOR_INPUT ?? (hostEnv.ORVLET_PHONE_SIMULATOR_IDB ? "hid" : "dom"),
}) {
  hostEnvironment = hostEnv;
  assert.ok(input === "hid" || input === "dom", `input is hid or dom, not ${input}`);
  assert.ok(input !== "hid" || idb, "hid input needs ORVLET_PHONE_SIMULATOR_IDB (the idb client)");
  const certificate = await leafCertificate(address, port);
  const normalize = (value) => value.replace(/:/gu, "").toLowerCase();
  assert.equal(normalize(certificate.fingerprint256), normalize(settingsFingerprint), "the served certificate is the one Settings shows");
  assert.ok(certificate.checkIP(address), `the certificate names ${address}`);
  const certificatePath = join(directory, "phone-trusted-certificate.pem");
  await writeFile(certificatePath, certificate.toString());
  const receipt = {
    address,
    deviceType,
    steps: [],
    certificateSubjectAltName: certificate.subjectAltName,
    input,
    inputMethod:
      input === "hid"
        ? "real touches and on-screen keyboard key taps injected as HID events by idb_companion; no WebDriver session"
        : "DOM events from WebDriver scripts: button click() and field value with input/change events; no touch, no on-screen keyboard",
  };
  const runtime = await newestIosRuntime();
  receipt.runtime = `${runtime.name} (${runtime.buildversion})`;
  const udid = await simctl(["create", `orvlet-phone-start-${process.pid}`, deviceType, runtime.identifier]);
  receipt.disposableDevice = udid;
  let driverProcess;
  let hid;
  const driver = new WebDriver(await freePort());
  const deviceShot = (name) => simctl(["io", udid, "screenshot", join(directory, name)], 60_000).catch(() => undefined);
  const url = `https://${address}:${port}/#fp=${settingsFingerprint}`;
  receipt.url = url;
  try {
    await simctl(["boot", udid]);
    await simctl(["bootstatus", udid, "-b"], 300_000);
    if (input === "hid") {
      // Keyboard settings of the disposable device: no autocorrection or predictive replacement, so
      // the typed prompt arrives as typed (a person would correct it by hand).
      for (const [key, value] of [["KeyboardAutocorrection", "NO"], ["KeyboardPrediction", "NO"], ["DidShowContinuousPathIntroduction", "YES"]]) {
        await simctl(["spawn", udid, "defaults", "write", "com.apple.keyboard.preferences", key, "-bool", value]);
      }
      hid = new SimulatorHid({ idb, companion: idbCompanion, udid, env: hostEnv });
      await hid.start();
      receipt.browser = `Mobile Safari on ${runtime.name} (${deviceType}, simulator), no automation session`;
      await personOnPhone({ hid, simctl, udid, url, code, settingsFingerprint, prompt, answer, allowedProjects, notAllowedProjects, onPending, receipt, deviceShot });
      receipt.hidActions = hid.log.length;
      return receipt;
    }
    // Settings → Apps → Safari → Advanced → Remote Automation on the disposable device.
    for (const domain of ["com.apple.WebInspector", "com.apple.mobilesafari"]) {
      await simctl(["spawn", udid, "defaults", "write", domain, "RemoteAutomationEnabled", "-bool", "YES"]);
      await simctl(["spawn", udid, "defaults", "write", domain, "RemoteInspectorEnabled", "-bool", "YES"]);
    }
    const driverPort = Number(new URL(driver.base).port);
    driverProcess = spawn("/usr/bin/safaridriver", ["-p", String(driverPort)], { stdio: "ignore", env: hostEnv });
    await waitPort(driverPort, "safaridriver listens");
    const capabilities = await driver.start({
      browserName: "Safari",
      platformName: "iOS",
      "safari:useSimulator": true,
      "safari:deviceUDID": udid,
      acceptInsecureCerts: false,
    });
    receipt.browser = `${capabilities.browserName} ${capabilities.browserVersion} on ${capabilities.platformName} ${capabilities["safari:platformVersion"]} (${capabilities["safari:deviceType"]}, simulator)`;
    receipt.userAgent = await driver.script("return navigator.userAgent;");
    // Before the certificate is trusted, Safari must refuse the page for its certificate. Under
    // automation Safari shows its error page instead of the warning a person can click through. The
    // listener is up (the certificate was just read from it), so a refusal that does not name the
    // certificate is a failure.
    const untrusted = { appServed: false };
    try {
      await driver.go(url);
    } catch (error) {
      untrusted.webdriverError = `${error.webdriver ?? ""} ${error.webdriverMessage ?? error.message}`.trim();
    }
    untrusted.title = await driver.script("return document.title;").catch(() => "");
    untrusted.bodyText = await driver.bodyText().catch(() => "");
    untrusted.appServed = await driver.find("css selector", "#app").then(() => true, () => false);
    const refusal = classifyUntrustedLoad(untrusted);
    receipt.untrustedRefusal = refusal.detail;
    await deviceShot("phone-sim-untrusted.png");
    assert.ok(refusal.refused && refusal.certificate, `Safari refuses the self-signed certificate until it is trusted: ${refusal.detail}`);
    await simctl(["keychain", udid, "add-root-cert", certificatePath]);
    receipt.steps.push("trusted exactly the certificate whose fingerprint matches Settings");
    await driver.go(url);
    const code$ = await driver.waitFind("css selector", "#code", "the pair screen");
    receipt.pairPageText = (await driver.bodyText()).slice(0, 600);
    await deviceShot("phone-sim-pair.png");
    await driver.click(code$);
    await driver.type(code$, code);
    await driver.click(await driver.find("xpath", "//button[normalize-space()='Pair']"));
    receipt.steps.push("paired with the code entered in the page's field and its Pair button (dom)");
    await driver.click(await driver.waitFind("css selector", "#new-task", "the task list after pairing"));
    await driver.waitFind("css selector", "#new-project", "New task");
    receipt.projects = await driver.script("return [...document.querySelectorAll('#new-project option')].map((o) => o.textContent);");
    receipt.models = await driver.script("return [...document.querySelectorAll('#new-model option')].map((o) => o.textContent);");
    const listProblems = projectListProblems(receipt.projects, { allowed: allowedProjects, notAllowed: notAllowedProjects });
    assert.deepEqual(listProblems, [], `the phone offers exactly the allowed projects (${receipt.projects.join(", ")})`);
    receipt.modeLine = (await driver.waitText(/Runs in Ask before changes[^\n]*/u, "the mode line")).match;
    // The phone's own API, called from Safari with this device's token: what it offers and that it
    // refuses a project outside the allowlist (the page never offers one).
    receipt.apiProbe = await driver.asyncScript(
      `const done = arguments[arguments.length - 1];
       const token = localStorage.getItem("orvlet-remote-control-token");
       const call = (path, init = {}) => fetch("/api/v1/" + path, { ...init, cache: "no-store", credentials: "omit",
         headers: { Authorization: "Bearer " + token, ...(init.body ? { "Content-Type": "application/json" } : {}) } })
         .then(async (response) => ({ status: response.status, body: await response.json().catch(() => null) }));
       (async () => {
         const options = await call("start-options");
         const unknown = await call("tasks", { method: "POST", body: JSON.stringify({ projectId: "not-in-the-allowlist", prompt: "x" }) });
         const withPath = await call("tasks", { method: "POST", body: JSON.stringify({ projectId: options.body.projects[0].id, prompt: "x", workspace: arguments[0] }) });
         done({ options, unknown, withPath });
       })().catch((error) => done({ error: String(error) }));`,
      [notAllowedProjects[0] ?? "/"],
    );
    const probe = receipt.apiProbe;
    assert.equal(probe.error, undefined, `API probe: ${probe.error}`);
    assert.deepEqual(probe.options.body.projects.map((project) => project.name), allowedProjects, "start-options lists only the allowed projects");
    assert.equal(JSON.stringify(probe.options.body).includes("/"), false, "start-options carries no path");
    assert.deepEqual(probe.unknown, { status: 200, body: { outcome: "refused", message: "This project does not allow new tasks from paired devices." } });
    assert.equal(probe.withPath.status, 400, "a start naming a folder is rejected");
    receipt.steps.push("the phone's API refused a project outside the allowlist and a start naming a folder");
    const prompt$ = await driver.find("css selector", "#prompt");
    await driver.click(prompt$);
    await driver.type(prompt$, prompt);
    await deviceShot("phone-sim-new-task.png");
    await driver.click(await driver.find("css selector", "#start-task"));
    receipt.steps.push("started a task from New task (dom)");
    // The task stops for an approval on the Mac; the phone shows it but this run does not answer it.
    receipt.pendingOnPhone = (await driver.waitText(/Approve once|Approve on your Mac/u, "the pending approval")).match;
    await deviceShot("phone-sim-approval.png");
    // The Mac answers only after the phone has shown the pending approval.
    onPending?.();
    receipt.taskPageText = (await driver.waitText(new RegExp(escapeRegExp(answer), "u"), "the answer")).text.slice(0, 800);
    await deviceShot("phone-sim-task.png");
    receipt.steps.push("the phone shows the new task and its answer");
    return receipt;
  } catch (error) {
    await deviceShot("phone-sim-failure.png");
    const page = hid ? await hid.text().catch(() => "") : await driver.bodyText().catch(() => "");
    error.receipt = receipt;
    error.message = `${error.message} (steps: ${receipt.steps.join("; ") || "none"}; screen: ${String(page).slice(0, 300)}; hid: ${(hid?.log ?? []).slice(-5).join(" / ")})`;
    throw error;
  } finally {
    await driver.end();
    if (driverProcess && driverProcess.exitCode === null) driverProcess.kill("SIGTERM");
    await hid?.stop();
    await simctl(["shutdown", udid], 120_000).catch(() => undefined);
    await simctl(["delete", udid], 120_000).catch(() => undefined);
  }
}
