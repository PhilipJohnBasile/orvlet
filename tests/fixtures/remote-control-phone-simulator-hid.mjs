// Real touch and on-screen keyboard input for the simulator phone of remote-control-phone-start.mjs
// ("hid" input in remote-control-phone-simulator.mjs; specs/remote-control.md, "Acceptance"):
// idb_companion injects HID touch events into the disposable device and the device's accessibility
// tree gives positions and text. No WebDriver session is open meanwhile, so Safari takes ordinary
// user input and nothing sets a field's value or clicks a control by script.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer, connect as connectTcp } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  candidatePoints,
  center,
  certificateSha256FromDetails,
  classifyUntrustedLoad,
  flattenAxTree,
  keyboardDoneTargets,
  keyboardKeys,
  keyRowsTop,
  nextKeyFor,
  projectListProblems,
  sameFingerprint,
} from "./remote-control-phone-checks.mjs";

const run = promisify(execFile);
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const portOpen = (port) =>
  new Promise((resolve) => {
    const socket = connectTcp({ host: "127.0.0.1", port }, () => {
      socket.end();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

export async function waitPort(port, label, timeoutMs = 30_000) {
  const until = Date.now() + timeoutMs;
  while (!(await portOpen(port))) {
    assert.ok(Date.now() < until, label);
    await delay(250);
  }
}

/**
 * A person's hands on the disposable device: HID touches injected by idb_companion, with positions
 * and text read from the device's accessibility tree. Web content is read through idb's "axbridge"
 * backend (the only one that sees Safari's web content), the keyboard, alerts, menus and sheets
 * through its standard backend.
 */
/**
 * The point lookup found the element itself, or something inside it (the text of a button, the
 * value shown in a menu button).
 */
function hitsElement(there, element) {
  if (there.label === element.label && there.type === element.type) return true;
  const inner = there.frame;
  const outer = element.frame;
  if (!inner || !outer) return false;
  const slack = 1;
  return (
    inner.x >= outer.x - slack &&
    inner.y >= outer.y - slack &&
    inner.x + inner.width <= outer.x + outer.width + slack &&
    inner.y + inner.height <= outer.y + outer.height + slack
  );
}

export class SimulatorHid {
  constructor({ idb, companion, udid, env = process.env }) {
    this.env = env;
    this.idbPath = idb;
    this.companionPath = companion;
    this.udid = udid;
    this.log = [];
  }
  async start() {
    this.port = await freePort();
    this.companion = spawn(this.companionPath, ["--udid", this.udid, "--grpc-port", String(this.port)], {
      stdio: "ignore",
      env: this.env,
    });
    await waitPort(this.port, "idb_companion listens", 60_000);
  }
  async idb(args, timeout = 60_000) {
    const { stdout } = await run(this.idbPath, ["--companion", `localhost:${this.port}`, ...args], {
      timeout,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...this.env, AI_AGENT: "orvlet-acceptance/1/remote-control-phone-start" },
    });
    return stdout.trim();
  }
  async elements({ web = false } = {}) {
    const api = web ? ["--api", "axbridge"] : [];
    for (let attempt = 0; ; attempt += 1) {
      try {
        return flattenAxTree(JSON.parse(await this.idb(["ui", "describe-all", ...api, "--format", "nested", "--json"])));
      } catch (error) {
        // While Safari loads or the keyboard animates ("Simulator display changed during the
        // operation", no frontmost application yet): read again.
        if (attempt >= 8) throw error;
        await delay(500);
      }
    }
  }
  async pointInfo(point) {
    try {
      const found = JSON.parse(await this.idb(["ui", "describe-point", String(point.x), String(point.y), "--api", "axbridge", "--json"]));
      return { label: found?.AXLabel ?? null, type: found?.type ?? null, frame: found?.frame ?? null };
    } catch {
      return { label: null, type: null, frame: null };
    }
  }
  async tap(point, reason) {
    this.log.push(`tap ${point.x},${point.y} ${reason}`);
    await this.idb(["ui", "tap", String(point.x), String(point.y), "--reason", reason.slice(0, 200)]);
  }
  /** All text the page and Safari show, one element per line. */
  async text({ web = true } = {}) {
    return (await this.elements({ web }))
      .flatMap((element) => [element.label, element.value])
      .filter((value) => typeof value === "string" && value.trim() !== "" && !/scroll bar/u.test(value))
      .join("\n");
  }
  async waitText(pattern, label, { timeoutMs = 90_000, web = true } = {}) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const text = await this.text({ web });
      const match = pattern.exec(text);
      if (match) return { text, match: match[0] };
      if (Date.now() > until) throw new Error(`${label}: not shown within ${timeoutMs} ms. Screen: ${text.slice(0, 500)}`);
      await delay(700);
    }
  }
  async find(predicate, label, { web, timeoutMs = 30_000 } = {}) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const elements = await this.elements({ web });
      const match = elements.find((element) => element.frame && element.frame.width > 0 && predicate(element));
      if (match) return match;
      if (Date.now() > until) {
        const seen = elements.filter((element) => element.label).map((element) => `${element.type}:${element.label}@${Math.round(element.frame?.y ?? -1)}`);
        throw new Error(`${label}: not on the screen (seen: ${seen.slice(0, 50).join(" | ")})`);
      }
      await delay(500);
    }
  }
  /**
   * Taps a web element. The tree can report web frames relative to the page until a point lookup
   * has run, so each candidate point is checked with the device's point lookup and the tree is read
   * again when none is the element. A link that wraps over two lines has a frame whose center falls
   * between its words: with `until`, the next point that is the element is tried until the tap had
   * its effect.
   */
  async tapWeb(predicate, label, { until } = {}) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const element = await this.find(predicate, label, { web: true });
      for (const point of candidatePoints(element.frame)) {
        const there = await this.pointInfo(point);
        if (!hitsElement(there, element)) continue;
        await this.tap(point, `tap ${label}`);
        if (!until) return element;
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          if (await until()) return element;
          await delay(400);
        }
      }
      await delay(500);
    }
    throw new Error(`${label}: no tap on that element had its effect`);
  }
  async shows(predicate, { web = false } = {}) {
    return (await this.elements({ web })).some((element) => element.frame && predicate(element));
  }
  /** Taps a native control (alert, sheet, menu): their frames are screen frames. */
  async tapNative(predicate, label, options = {}) {
    const element = await this.find(predicate, label, { web: false, ...options });
    await this.tap(center(element.frame), `tap ${label}`);
    return element;
  }
  async keyboard() {
    const all = await this.elements();
    const screen = all.find((element) => element.type === "Application" && element.frame)?.frame;
    const keys = keyboardKeys(all, (screen?.height ?? 874) * 0.55);
    return { all, keys, visible: keys.some((key) => key.label === "space") };
  }
  /** Waits for the on-screen keyboard; dismisses the one-time "slide to type" introduction. */
  async waitKeyboard(timeoutMs = 15_000) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const state = await this.keyboard();
      if (state.visible) return state;
      const intro = state.all.find((element) => element.label === "Continue" && element.type === "Button");
      if (intro) await this.tap(center(intro.frame), "dismiss the keyboard's one-time slide-to-type introduction");
      if (Date.now() > until) throw new Error("the on-screen keyboard did not appear");
      await delay(400);
    }
  }
  async keyboardClosed(timeoutMs = 4_000) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      if (!(await this.keyboard()).visible) return true;
      if (Date.now() > until) return false;
      await delay(300);
    }
  }
  /**
   * Closes the on-screen keyboard as a person does and returns how: the keyboard bar's Done (a
   * checkmark on iOS 26 and later), or a tap on plain page text (`pageText`, the start of a
   * StaticText's label) above the keyboard bar. Every way is checked by the keyboard going away.
   */
  async dismissKeyboard(pageText) {
    const state = await this.keyboard();
    if (!state.visible) return "the keyboard was not shown";
    const screen = state.all.find((element) => element.type === "Application" && element.frame)?.frame ?? { width: 402, height: 874 };
    const keysTop = keyRowsTop(state.keys);
    const tried = [];
    for (const target of keyboardDoneTargets(state.all, { keysTop, screenWidth: screen.width })) {
      await this.tap(center(target.element.frame), `close the keyboard: ${target.how}`);
      tried.push(target.how);
      if (await this.keyboardClosed()) return target.how;
    }
    // Plain page text above the keyboard bar: a tap outside the field ends editing.
    const barTop = (keysTop ?? screen.height * 0.6) - 80;
    const text = (await this.elements({ web: true })).find(
      (element) => element.type === "StaticText" && element.frame && String(element.label ?? "").startsWith(pageText) && element.frame.y > 40 && element.frame.y < barTop,
    );
    if (text) {
      for (const point of candidatePoints(text.frame).filter((candidate) => candidate.y < barTop)) {
        if (!hitsElement(await this.pointInfo(point), text)) continue;
        await this.tap(point, `close the keyboard: tap the page text "${pageText}"`);
        tried.push(`the page text "${pageText}"`);
        if (await this.keyboardClosed()) return `a tap on the page text "${pageText}"`;
        break;
      }
    }
    const bar = state.all
      .filter((element) => element.frame && keysTop !== null && element.frame.y >= keysTop - 90 && element.frame.y < keysTop)
      .map((element) => `${element.type}:${element.label ?? element.id}@${Math.round(element.frame.x)},${Math.round(element.frame.y)}`);
    throw new Error(`the on-screen keyboard did not close (tried: ${tried.join("; ") || "nothing found"}; elements above the keys: ${bar.join(" | ") || "none"})`);
  }
  /** Types on the on-screen keyboard, one key tap per character (pane switches included). */
  async typeOnScreen(text) {
    for (const char of text) {
      const tried = [];
      for (;;) {
        const { keys } = await this.waitKeyboard();
        const step = nextKeyFor(keys, char, tried);
        if (!step) throw new Error(`the on-screen keyboard has no key for "${char}" (keys: ${keys.map((key) => key.label).join(" ")})`);
        await this.tap(center(step.key.frame), step.types ? `key "${char}"` : `keyboard: ${step.key.label}`);
        if (step.types) break;
        tried.push(step.key.label);
        if (tried.length > 4) throw new Error(`could not reach the key for "${char}"`);
      }
    }
  }
  /** The web text field with this label (not its <label> text). */
  field(label) {
    return (element) => element.label === label && element.traits.includes("TextEntry");
  }
  async fieldValue(label) {
    return (await this.find(this.field(label), `the field "${label}"`, { web: true })).value;
  }
  async stop() {
    if (this.companion && this.companion.exitCode === null) this.companion.kill("SIGTERM");
  }
}

const isButton = (label) => (element) => element.label === label && element.type === "Button";

/**
 * A person's path on the phone with real touches and the on-screen keyboard, without any automation
 * session. Fills `receipt` with what the phone showed.
 */
export async function personOnPhone({ hid, simctl, udid, url, code, settingsFingerprint, prompt, answer, allowedProjects, notAllowedProjects, onPending, receipt, deviceShot }) {
  // Open the address the way a link or the address bar does.
  // On a freshly booted device Safari's first launch can show its Start Page with the address still
  // at 0%; a person opens the link again. At most three times.
  let warning;
  for (let open = 1; ; open += 1) {
    await simctl(["openurl", udid, url]);
    try {
      warning = await hid.waitText(/This Connection Is Not Private/u, "Safari's certificate warning", { timeoutMs: 40_000 });
      break;
    } catch (error) {
      if (open >= 3) throw error;
      receipt.steps.push(`opened the link again (attempt ${open + 1}): Safari had not loaded it`);
    }
  }
  const refusal = classifyUntrustedLoad({ appServed: /Pair this device/u.test(warning.text), bodyText: warning.text });
  receipt.untrustedRefusal = refusal.detail.slice(0, 300);
  await deviceShot("phone-sim-untrusted.png");
  assert.ok(refusal.refused && refusal.certificate, `Safari warns about the certificate before the page loads: ${refusal.detail}`);

  // Compare the certificate with Settings, as the owner's instructions say.
  await hid.tapWeb(isButton("Show Details"), "Show Details", { until: () => hid.shows(isButton("visit this website"), { web: true }) });
  await hid.tapWeb(isButton("view the certificate"), "view the certificate", { until: () => hid.shows(isButton("More Details")) });
  await hid.tapNative(isButton("More Details"), "More Details");
  let shown = null;
  for (let swipe = 0; swipe < 12 && !shown; swipe += 1) {
    shown = (await hid.elements()).map((element) => certificateSha256FromDetails(element.label)).find(Boolean) ?? null;
    if (!shown) await hid.idb(["ui", "swipe", "200", "700", "200", "250", "--duration", "0.4"]);
  }
  receipt.certificateShownOnPhone = shown;
  await deviceShot("phone-sim-certificate.png");
  assert.ok(shown, "the certificate details show a SHA-256 fingerprint");
  assert.ok(sameFingerprint(shown, settingsFingerprint), `the phone shows the fingerprint Settings shows (${shown} vs ${settingsFingerprint})`);
  receipt.steps.push("compared the SHA-256 that iOS shows in the certificate details with the one in Settings: equal");
  await hid.tapNative(isButton("Certificate"), "back to Certificate");
  await hid.tapNative(isButton("Done"), "Done");
  await hid.tapWeb(isButton("visit this website"), "visit this website", { until: () => hid.shows(isButton("Visit Website")) });
  await hid.tapNative(isButton("Visit Website"), "Visit Website");
  receipt.steps.push("accepted the warning: visit this website → Visit Website");

  await hid.waitText(/Pair this device/u, "the pair screen", { timeoutMs: 60_000 });
  await hid.tapWeb(hid.field("Pairing code"), "the Pairing code field");
  await hid.waitKeyboard();
  await deviceShot("phone-sim-keyboard.png");
  await hid.typeOnScreen(code);
  assert.equal(await hid.fieldValue("Pairing code"), code, "the code field holds what was typed on the keyboard");
  await deviceShot("phone-sim-pair.png");
  await hid.tapWeb(isButton("Pair"), "Pair");
  receipt.steps.push("typed the code on the on-screen keyboard and tapped Pair");

  await hid.tapWeb(isButton("New task"), "New task");
  receipt.modeLine = (await hid.waitText(/Runs in Ask before changes[^\n]*/u, "the New task form")).match;
  // The Project menu, as a person opens it: its choices are what the phone offers.
  const projectMenu = (element) => element.label === "Project" && element.type !== "StaticText" && element.value === allowedProjects[0];
  const menuOpen = async () =>
    (await hid.elements()).some((element) => element.label === allowedProjects[0] && element.frame && !element.traits.includes("WebContent"));
  await hid.tapWeb(projectMenu, "the Project menu", { until: menuOpen });
  const menu = await hid.elements();
  const native = menu.filter((element) => element.label && element.frame && !element.traits.includes("WebContent"));
  receipt.projectMenu = native.map((element) => `${element.type}:${element.label}`).slice(0, 40);
  await deviceShot("phone-sim-project-menu.png");
  receipt.projects = [...new Set([...allowedProjects, ...notAllowedProjects])].filter((name) => native.some((element) => element.label === name));
  const listProblems = projectListProblems(receipt.projects, { allowed: allowedProjects, notAllowed: notAllowedProjects });
  assert.deepEqual(listProblems, [], `the Project menu offers exactly the allowed projects (menu: ${receipt.projectMenu.join(", ")})`);
  await hid.tapNative((element) => element.label === allowedProjects[0] && !element.traits.includes("WebContent"), `the menu item "${allowedProjects[0]}"`);
  receipt.steps.push(`opened the Project menu: it offered ${receipt.projects.join(", ")} only`);

  await hid.tapWeb(hid.field("What should the task do?"), "the prompt field");
  await hid.waitKeyboard();
  await hid.typeOnScreen(prompt);
  assert.equal(await hid.fieldValue("What should the task do?"), prompt, "the prompt field holds what was typed on the keyboard");
  await deviceShot("phone-sim-new-task.png");
  receipt.keyboardClosedBy = await hid.dismissKeyboard("Runs in Ask before changes");
  await hid.tapWeb(isButton("Start task"), "Start task");
  receipt.steps.push("typed the prompt on the on-screen keyboard and tapped Start task");

  receipt.pendingOnPhone = (await hid.waitText(/Approve once|Approve on your Mac/u, "the pending approval")).match;
  await deviceShot("phone-sim-approval.png");
  onPending?.();
  receipt.taskPageText = (await hid.waitText(new RegExp(escapeRegExp(answer), "u"), "the answer")).text.slice(0, 800);
  await deviceShot("phone-sim-task.png");
  receipt.steps.push("the phone shows the new task and its answer");
}

