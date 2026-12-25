// Opt-in real Android emulator session for device-screen tests (specs/device-tools.md
// "Verification"). Boots an existing AVD headless and read-only (its files and snapshots are not
// changed), with no audio, DNS to loopback and airplane mode on, and observes the device through
// adb only: the focused window and the UI Automator tree. Shuts down only what it started.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// The account's real home: test harnesses may point HOME at a disposable directory, but the AVD and
// the SDK belong to the user's own home.
const accountHome = userInfo().homedir;
const deviceEnv = () => ({ ...process.env, HOME: accountHome });
export const androidSdk = () => process.env.ANDROID_HOME ?? join(accountHome, "Library", "Android", "sdk");

async function until(read, label, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Nodes of a UI Automator dump with their text, description, resource id and bounds. */
export function parseUiNodes(xml) {
  return [...xml.matchAll(/<node [^>]*>/gu)].map(([node]) => {
    const attribute = (name) => new RegExp(`${name}="([^"]*)"`, "u").exec(node)?.[1] ?? "";
    const bounds = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/u.exec(attribute("bounds"));
    return {
      text: attribute("text"),
      desc: attribute("content-desc"),
      id: attribute("resource-id"),
      bounds: bounds ? { left: Number(bounds[1]), top: Number(bounds[2]), right: Number(bounds[3]), bottom: Number(bounds[4]) } : null,
    };
  });
}

export function nodeCenter(node) {
  assert.ok(node?.bounds, "node has bounds");
  return { x: Math.round((node.bounds.left + node.bounds.right) / 2), y: Math.round((node.bounds.top + node.bounds.bottom) / 2) };
}

export async function startAndroidEmulator({ avd, port }) {
  const sdk = androidSdk();
  const adbPath = join(sdk, "platform-tools", "adb");
  const serial = `emulator-${port}`;
  const occupied = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" }).stdout.trim();
  assert.equal(occupied, "", `emulator console port ${port} is already in use`);
  const adbServerWasRunning = spawnSync("lsof", ["-nP", "-iTCP:5037", "-sTCP:LISTEN"], { encoding: "utf8" }).stdout.trim().length > 0;
  const child = spawn(
    join(sdk, "emulator", "emulator"),
    ["-avd", avd, "-port", String(port), "-read-only", "-no-snapshot", "-no-window", "-no-audio", "-no-boot-anim", "-no-metrics", "-dns-server", "127.0.0.1"],
    { stdio: "ignore", detached: true, env: deviceEnv() },
  );
  const adb = (...args) => spawnSync(adbPath, ["-s", serial, ...args], { encoding: "utf8", timeout: 30_000, env: deviceEnv() });
  const shell = (...args) => adb("shell", ...args).stdout ?? "";
  const session = {
    serial,
    adbPath,
    adbServerWasRunning,
    adb,
    shell,
    async stop() {
      spawnSync(adbPath, ["-s", serial, "emu", "kill"], { timeout: 15_000, env: deviceEnv() });
      await until(() => child.exitCode !== null || child.signalCode !== null, "emulator exit", 20_000).catch(() => undefined);
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
      if (!adbServerWasRunning) spawnSync(adbPath, ["kill-server"], { timeout: 15_000, env: deviceEnv() });
    },
    /** The package of the focused window, or "" while focus is in transition. */
    focusedPackage() {
      const line = shell("dumpsys", "window").split("\n").find((value) => value.includes("mCurrentFocus=Window{"));
      return /\s([\w.]+)\/[\w.$]+\}/u.exec(line ?? "")?.[1] ?? "";
    },
    uiNodes() {
      shell("uiautomator", "dump", "/data/local/tmp/orvlet-ui.xml");
      return parseUiNodes(shell("cat", "/data/local/tmp/orvlet-ui.xml"));
    },
    waitFor(read, label, timeoutMs = 20_000) {
      return until(read, label, timeoutMs);
    },
    size() {
      const match = /(\d+)x(\d+)/u.exec(shell("wm", "size"));
      assert.ok(match, "wm size");
      return { width: Number(match[1]), height: Number(match[2]) };
    },
  };
  try {
    spawnSync(adbPath, ["start-server"], { timeout: 30_000, env: deviceEnv() });
    await until(() => shell("getprop", "sys.boot_completed").trim() === "1", "the emulator booted", 300_000);
    shell("cmd", "connectivity", "airplane-mode", "enable");
    // Boot completes before the launcher has finished starting ("Pixel is starting…").
    await until(() => session.uiNodes().some((node) => node.id.endsWith(":id/workspace")), "the launcher workspace", 120_000);
  } catch (error) {
    await session.stop();
    throw error;
  }
  return session;
}

/** The launcher package that owns the home screen, taken from the workspace view's resource id. */
export function launcherPackage(nodes) {
  const workspace = nodes.find((node) => node.id.endsWith(":id/workspace"));
  return workspace ? workspace.id.split(":")[0] : "";
}
