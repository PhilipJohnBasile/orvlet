// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mobile-device.test.ts
// Device tools (specs/device-tools.md) against fake simctl, adb, emulator and axe executables.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  detectMobileDeviceTools,
  isLoopbackPortListening,
  runMobileDeviceCommand,
} from "../../../../../packages/shared/src/mobile-devices-node.ts";
import { MobileDeviceManager } from "../src/mobile-device/manager.ts";

const UDID = "11111111-2222-3333-4444-555555555555";
// 1x1 PNG with a 750x1334 header size (only the header is read).
function fakePngBase64(width: number, height: number): string {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "ascii");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes.toString("base64");
}

async function script(dir: string, name: string, body: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, `#!/usr/bin/env node\n${body}`);
  await chmod(path, 0o755);
  return path;
}

const LOG_ARGV = `const fs = require("node:fs"); fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify([require("node:path").basename(process.argv[1]), ...process.argv.slice(2)]) + "\\n");\nconst a = process.argv.slice(2);\n`;

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "orvlet-mobile-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  await mkdir(bin, { recursive: true });
  await mkdir(home, { recursive: true });
  const typeBundle = join(root, "iPhone Test.simdevicetype");
  await mkdir(join(typeBundle, "Contents", "Resources"), { recursive: true });
  await writeFile(
    join(typeBundle, "Contents", "Resources", "profile.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>mainScreenScale</key><real>2</real></dict></plist>\n`,
  );
  const devices = {
    devices: {
      "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
        { udid: UDID, name: "iPhone Test", state: "Shutdown", isAvailable: true, deviceTypeIdentifier: "com.test.iphone" },
      ],
    },
  };
  await script(
    bin,
    "simctl",
    `${LOG_ARGV}
if (a[0] === "list" && a[1] === "devices") { process.stdout.write(${JSON.stringify(JSON.stringify(devices))}); process.exit(0); }
if (a[0] === "list" && a[1] === "devicetypes") { process.stdout.write(JSON.stringify({ devicetypes: [{ identifier: "com.test.iphone", bundlePath: ${JSON.stringify(typeBundle)} }] })); process.exit(0); }
if (a[0] === "io") { require("node:fs").writeFileSync(a[a.length - 1], Buffer.from(${JSON.stringify(fakePngBase64(750, 1334))}, "base64")); process.exit(0); }
if (a[0] === "spawn") { let i = 0; const t = setInterval(() => { console.log("log line " + (i++)); }, 20); process.on("SIGTERM", () => { clearInterval(t); process.exit(0); }); return; }
if (a[0] === "launch") { console.log(a[3] + ": 4242"); process.exit(0); }
if (a[0] === "install" && !require("node:fs").existsSync(a[2])) { console.error("missing"); process.exit(3); }
process.exit(0);
`,
  );
  await script(bin, "axe", `${LOG_ARGV}process.exit(0);\n`);
  await script(
    bin,
    "adb",
    `${LOG_ARGV}
const port = Number(a[1]);
if (a.includes("nodaemon")) { const s = require("node:net").createServer((c) => c.end()); s.listen(port, "127.0.0.1"); process.on("SIGTERM", () => process.exit(0)); return; }
const rest = a.slice(2);
if (rest[0] === "devices") { console.log("List of devices attached\\nemulator-5554          device product:sdk model:sdk_gphone64 transport_id:1\\nR58M1234 device usb:1\\n"); process.exit(0); }
if (rest[2] === "emu" && rest[3] === "avd") { console.log("Pixel_8\\r\\nOK"); process.exit(0); }
if (rest[2] === "exec-out") { process.stdout.write(Buffer.from(${JSON.stringify(fakePngBase64(1080, 2400))}, "base64")); process.exit(0); }
if (rest[2] === "logcat") { for (let i = 0; i < 50; i++) console.log("logcat " + i); process.exit(0); }
process.exit(0);
`,
  );
  await script(bin, "emulator", `${LOG_ARGV}if (a[0] === "-list-avds") console.log("INFO | something\\nPixel_8\\n"); process.exit(0);\n`);
  const log = join(root, "argv.log");
  await writeFile(log, "");
  return { root, bin, home, log };
}

async function argv(log: string): Promise<string[][]> {
  return (await readFile(log, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("detection finds tools on PATH and in the Android SDK and runs nothing", async () => {
  const f = await fixture();
  try {
    const env = { PATH: f.bin, HOME: f.home, FAKE_LOG: f.log };
    const tools = await detectMobileDeviceTools({
      env,
      platform: "darwin",
      xcodeSelectLink: join(f.root, "none"),
      defaultDeveloperDir: join(f.root, "none"),
    });
    assert.equal(tools.simctl, join(f.bin, "simctl"));
    assert.deepEqual(tools.iosInput, { kind: "axe", path: join(f.bin, "axe") });
    assert.equal(tools.adb, join(f.bin, "adb"));
    assert.equal(tools.emulator, join(f.bin, "emulator"));
    assert.equal(tools.adbPort, 5037);
    assert.deepEqual(await argv(f.log), [], "detection executes nothing");

    const none = await detectMobileDeviceTools({
      env: { PATH: join(f.root, "empty"), HOME: f.home },
      platform: "darwin",
      xcodeSelectLink: join(f.root, "none"),
      defaultDeveloperDir: join(f.root, "none"),
    });
    assert.equal(none.simctl, undefined);
    assert.equal(none.adb, undefined);
    assert.equal(new MobileDeviceManager(none).availability().ios, false);

    // The Android SDK default location under HOME.
    const sdkTools = join(f.home, "Library", "Android", "sdk", "platform-tools");
    await mkdir(sdkTools, { recursive: true });
    await script(sdkTools, "adb", "process.exit(0);\n");
    const sdk = await detectMobileDeviceTools({ env: { PATH: "", HOME: f.home }, platform: "darwin", defaultDeveloperDir: join(f.root, "none") });
    assert.equal(sdk.adb, join(sdkTools, "adb"));
    // Linux never looks for simctl.
    const linux = await detectMobileDeviceTools({ env: { PATH: f.bin, HOME: f.home }, platform: "linux" });
    assert.equal(linux.simctl, undefined);
    assert.equal(linux.adb, join(f.bin, "adb"));
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("iOS actions run simctl and axe with argument vectors", async () => {
  const f = await fixture();
  try {
    const env = { ...process.env, PATH: `${f.bin}:${process.env.PATH ?? ""}`, FAKE_LOG: f.log };
    const tools = await detectMobileDeviceTools({ env, platform: "darwin", defaultDeveloperDir: join(f.root, "none"), xcodeSelectLink: join(f.root, "none") });
    const manager = new MobileDeviceManager(tools, env);

    const list = await manager.list("ios");
    assert.ok(list.ok);
    assert.deepEqual(list.value.devices[0], { id: UDID, name: "iPhone Test", state: "shutdown", detail: "iOS 18.2" });
    assert.equal(await manager.describe("ios", UDID.toLowerCase()), "iPhone Test");

    const boot = await manager.boot({ platform: "ios", device: UDID });
    assert.deepEqual(boot, { ok: true, value: { id: UDID, name: "iPhone Test", alreadyRunning: false } });

    const badInstall = await manager.install("ios", UDID, join(f.root, "Nope.app"));
    assert.equal(badInstall.ok, false, "a missing .app is refused before simctl runs");

    const launch = await manager.launch({ platform: "ios", device: UDID, bundleId: "com.example.App" });
    assert.ok(launch.ok);

    const shot = await manager.screenshot("ios", UDID);
    assert.ok(shot.ok);
    assert.equal(shot.value.width, 750);
    assert.equal(shot.value.inputUnitsPerPixel, 0.5, "scale 2 from the device type's profile.plist");

    assert.ok((await manager.tap("ios", UDID, 10, 20)).ok);
    assert.ok((await manager.typeText("ios", UDID, "-rf hello")).ok);
    const refused = await manager.boot({ platform: "ios", device: "booted" });
    assert.equal(refused.ok, false);

    const logs = await manager.logs({ platform: "ios", device: UDID, seconds: 1, lines: 5 });
    assert.ok(logs.ok);
    assert.equal(logs.value.text.split("\n").length, 5);
    assert.equal(logs.value.truncated, true);

    const calls = await argv(f.log);
    const simctl = calls.filter((call) => call[0] === "simctl").map((call) => call.slice(1));
    assert.ok(simctl.some((call) => call.join(" ") === `bootstatus ${UDID} -b`));
    assert.ok(simctl.some((call) => call.join(" ") === `launch --terminate-running-process ${UDID} com.example.App`));
    const io = simctl.find((call) => call[0] === "io");
    assert.deepEqual(io?.slice(0, 4), ["io", UDID, "screenshot", "--type=png"]);
    assert.match(io?.[4] ?? "", /orvlet-simshot-[^/]+\/screen\.png$/u, "written to a private temporary file");
    assert.ok(!simctl.some((call) => call[0] === "install"), "install never ran");
    const axe = calls.filter((call) => call[0] === "axe").map((call) => call.slice(1));
    assert.deepEqual(axe[0], ["tap", "-x", "10", "-y", "20", "--udid", UDID]);
    assert.deepEqual(axe[1], ["type", "--udid", UDID, "--", "-rf hello"]);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("iOS input without axe or idb fails with input_unavailable", async () => {
  const f = await fixture();
  try {
    const env = { ...process.env, PATH: `${f.bin}:${process.env.PATH ?? ""}`, FAKE_LOG: f.log };
    const manager = new MobileDeviceManager({ simctl: join(f.bin, "simctl"), adbPort: 5037 }, env);
    const tap = await manager.tap("ios", UDID, 1, 1);
    assert.equal(tap.ok, false);
    assert.equal(!tap.ok && tap.code, "input_unavailable");
    assert.equal(manager.availability().iosInput, undefined);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("Android: an adb server is started as a watched nodaemon child only when none listens", async () => {
  const f = await fixture();
  const port = await freePort();
  const env = { ...process.env, PATH: `${f.bin}:${process.env.PATH ?? ""}`, FAKE_LOG: f.log, ANDROID_ADB_SERVER_PORT: String(port) };
  const manager = new MobileDeviceManager(
    await detectMobileDeviceTools({ env, platform: "darwin", defaultDeveloperDir: join(f.root, "none"), xcodeSelectLink: join(f.root, "none") }),
    env,
  );
  try {
    const list = await manager.list("android");
    assert.ok(list.ok);
    assert.deepEqual(
      list.value.devices.map((device) => [device.id, device.name, device.state]),
      [["emulator-5554", "Pixel 8", "booted"]],
      "physical devices are not listed",
    );
    assert.deepEqual(list.value.avds, ["Pixel_8"]);
    const serverCalls = (await argv(f.log)).filter((call) => call.includes("nodaemon"));
    assert.deepEqual(serverCalls, [["adb", "-P", String(port), "server", "nodaemon"]]);

    assert.ok((await manager.typeText("android", "emulator-5554", "it's a test; rm -rf /")).ok);
    assert.ok((await manager.openUrl("android", "emulator-5554", "myapp://item/1?x=1&y=2")).ok);
    assert.equal((await manager.tap("android", "R58M1234", 1, 1)).ok, false, "physical device refused");
    const shell = (await argv(f.log)).filter((call) => call[5] === "shell").map((call) => call[6]);
    assert.ok(shell.includes(`input text 'it'\\''s%sa%stest;%srm%s-rf%s/'`), shell.join("\n"));
    assert.ok(shell.includes(`am start -W -a android.intent.action.VIEW -d 'myapp://item/1?x=1&y=2'`));

    const shot = await manager.screenshot("android", "emulator-5554");
    assert.ok(shot.ok && shot.value.width === 1080 && shot.value.inputUnitsPerPixel === 1);
    const logs = await manager.logs({ platform: "android", device: "emulator-5554", lines: 10, filter: "MyTag:D *:S" });
    assert.ok(logs.ok && logs.value.truncated);
    const badFilter = await manager.logs({ platform: "android", device: "emulator-5554", lines: 10, filter: "x;reboot" });
    assert.equal(badFilter.ok, false);
  } finally {
    await manager.close();
    assert.equal(await isLoopbackPortListening(port), false, "the server Orvlet started is stopped");
    await rm(f.root, { recursive: true, force: true });
  }

  // A server that already listens is used and never started or stopped.
  const g = await fixture();
  const existing: Server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => existing.listen(port, "127.0.0.1", resolve));
  const env2 = { ...env, PATH: `${g.bin}:${process.env.PATH ?? ""}`, FAKE_LOG: g.log };
  const second = new MobileDeviceManager({ adb: join(g.bin, "adb"), adbPort: port }, env2);
  try {
    assert.ok((await second.list("android")).ok);
    assert.equal((await argv(g.log)).filter((call) => call.includes("nodaemon")).length, 0);
    await second.close();
    assert.equal(await isLoopbackPortListening(port), true);
  } finally {
    await new Promise<void>((resolve) => existing.close(() => resolve()));
    await rm(g.root, { recursive: true, force: true });
  }
});

test("commands are bounded: output is capped and a timeout ends the whole process group", async () => {
  const big = await runMobileDeviceCommand(process.execPath, ["-e", "process.stdout.write('x'.repeat(1_000_000))"], {
    timeoutMs: 10_000,
    maxStdoutBytes: 1_000,
  });
  assert.equal(big.stdout.length, 1_000);
  assert.equal(big.stdoutTruncated, true);

  const root = await mkdtemp(join(tmpdir(), "orvlet-mobile-timeout-"));
  try {
    const pidFile = join(root, "child.pid");
    const started = Date.now();
    const slow = await runMobileDeviceCommand(
      process.execPath,
      [
        "-e",
        `const c = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{}, 1000)"], { stdio: "ignore" }); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setInterval(() => {}, 1000);`,
      ],
      { timeoutMs: 500, maxStdoutBytes: 1_000, killGraceMs: 300 },
    );
    assert.equal(slow.timedOut, true);
    assert.ok(Date.now() - started < 5_000);
    const grandchild = Number(await readFile(pidFile, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.throws(() => process.kill(grandchild, 0), "the grandchild that ignores SIGTERM is killed with the group");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
