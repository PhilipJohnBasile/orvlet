// Android Emulator actions through adb and emulator (specs/device-tools.md).

import { stat } from "node:fs/promises";
import type { MobileDeviceListEntry, MobileDevicePortResult, MobileDeviceScreenshot } from "@orvlet/contracts";
import {
  ANDROID_KEY_EVENTS,
  encodeAndroidInputText,
  isAndroidActivityName,
  isAndroidAvdName,
  isAndroidEmulatorSerial,
  isAndroidPackageName,
  isMobileDeviceUrl,
  parseAdbDevices,
  parseEmulatorAvdList,
  parseEmulatorAvdName,
  quoteForDeviceShell,
  readPngSize,
} from "@orvlet/shared/mobile-devices";
import {
  isLoopbackPortListening,
  startMobileLongLivedProcess,
  type MobileDeviceToolLocations,
  type MobileLongLivedProcess,
} from "@orvlet/shared/mobile-devices-node";
import { commandFailure, fail, IMAGE_OUTPUT_LIMIT, lastLines, LONG_TIMEOUT_MS, ok, runCommand, sleep, succeeded } from "./command.js";

type Result<T> = MobileDevicePortResult<T>;
type Options = { signal?: AbortSignal };

const LOGCAT_FILTER = /^[A-Za-z0-9_.*-]+:[VDIWEFS*]$/u;
const FIRST_CONSOLE_PORT = 5554;
const LAST_CONSOLE_PORT = 5682;

export class AndroidEmulatorControl {
  private server: MobileLongLivedProcess | undefined;
  private serverStarting: Promise<Result<void>> | undefined;
  private readonly emulators = new Map<string, { avd: string; process: MobileLongLivedProcess }>();
  private readonly names = new Map<string, string>();

  constructor(
    private readonly tools: MobileDeviceToolLocations,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  /**
   * Makes sure an adb server is listening. When none is, it starts `adb server nodaemon` as a
   * watched child, so no daemonized server outlives Orvlet; a server that already runs is used.
   */
  ensureServer(options: Options = {}): Promise<Result<void>> {
    this.serverStarting ??= this.startServer(options).finally(() => {
      this.serverStarting = undefined;
    });
    return this.serverStarting;
  }

  private async startServer(options: Options): Promise<Result<void>> {
    const port = this.tools.adbPort;
    if (await isLoopbackPortListening(port)) return ok(undefined);
    if (!this.server?.isRunning()) {
      this.server = startMobileLongLivedProcess(this.tools.adb!, ["-P", String(port), "server", "nodaemon"], { env: this.env });
    }
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !options.signal?.aborted) {
      if (await isLoopbackPortListening(port)) return ok(undefined);
      if (!this.server.isRunning()) {
        return fail("adb_server_failed", `The adb server stopped: ${this.server.output().trim().slice(-1_000)}`);
      }
      await sleep(200, options.signal);
    }
    return fail("adb_server_failed", "The adb server did not start listening in time.");
  }

  private async adb(args: readonly string[], options: Options & { timeoutMs?: number; maxStdoutBytes?: number } = {}) {
    const server = await this.ensureServer(options);
    if (!server.ok) return server;
    const result = await runCommand({ file: this.tools.adb!, args: ["-P", String(this.tools.adbPort), ...args], env: this.env, ...options });
    return ok(result);
  }

  private async shell(serial: string, command: string, what: string, options: Options & { timeoutMs?: number } = {}) {
    const run = await this.adb(["-s", serial, "shell", command], options);
    if (!run.ok) return run;
    return succeeded(run.value) ? ok(run.value.stdout.toString("utf8")) : commandFailure(what, run.value);
  }

  private async avdName(serial: string, options: Options): Promise<string | undefined> {
    const known = this.names.get(serial);
    if (known) return known;
    const run = await this.adb(["-s", serial, "emu", "avd", "name"], { ...options, timeoutMs: 5_000 });
    const name = run.ok && succeeded(run.value) ? parseEmulatorAvdName(run.value.stdout.toString("utf8")) : undefined;
    if (name) this.names.set(serial, name);
    return name;
  }

  private async running(options: Options) {
    const run = await this.adb(["devices", "-l"], options);
    if (!run.ok) return run;
    if (!succeeded(run.value)) return commandFailure("adb devices", run.value);
    return ok(parseAdbDevices(run.value.stdout.toString("utf8")));
  }

  private async avds(options: Options): Promise<string[]> {
    if (!this.tools.emulator) return [];
    const run = await runCommand({ file: this.tools.emulator, args: ["-list-avds"], env: this.env, timeoutMs: 15_000, ...options });
    return succeeded(run) ? parseEmulatorAvdList(run.stdout.toString("utf8")) : [];
  }

  async list(options: Options = {}): Promise<Result<{ devices: MobileDeviceListEntry[]; avds: string[] }>> {
    const running = await this.running(options);
    if (!running.ok) return running;
    const devices: MobileDeviceListEntry[] = [];
    for (const entry of running.value) {
      const avd = entry.state === "device" ? await this.avdName(entry.serial, options) : undefined;
      devices.push({
        id: entry.serial,
        name: avd?.replace(/_/gu, " ") ?? entry.model ?? entry.serial,
        state: entry.state === "device" ? "booted" : entry.state === "offline" ? "offline" : "unknown",
        ...(avd ? { detail: `avd=${avd}`, avd } : {}),
      });
    }
    return ok({ devices, avds: await this.avds(options) });
  }

  async describe(serial: string, options: Options = {}): Promise<string | undefined> {
    const avd = this.names.get(serial) ?? (isAndroidEmulatorSerial(serial) ? await this.avdName(serial, options) : undefined);
    return avd?.replace(/_/gu, " ");
  }

  private async freeConsolePort(used: ReadonlySet<number>): Promise<number | undefined> {
    for (let port = FIRST_CONSOLE_PORT; port <= LAST_CONSOLE_PORT; port += 2) {
      if (used.has(port)) continue;
      if ((await isLoopbackPortListening(port, 200)) || (await isLoopbackPortListening(port + 1, 200))) continue;
      return port;
    }
    return undefined;
  }

  async boot(avd: string, headless: boolean, options: Options = {}): Promise<Result<{ id: string; name: string; alreadyRunning: boolean }>> {
    if (!this.tools.emulator) return fail("emulator_missing", "The Android emulator binary was not found.");
    if (!isAndroidAvdName(avd)) return fail("invalid_request", "avd is not an AVD name.");
    const known = await this.avds(options);
    if (!known.includes(avd)) return fail("avd_not_found", `No AVD named ${avd}. Call list.`);
    const running = await this.running(options);
    if (!running.ok) return running;
    for (const entry of running.value) {
      if (entry.state === "device" && (await this.avdName(entry.serial, options)) === avd) {
        return ok({ id: entry.serial, name: avd.replace(/_/gu, " "), alreadyRunning: true });
      }
    }
    const used = new Set(running.value.map((entry) => Number.parseInt(entry.serial.slice("emulator-".length), 10)));
    const port = await this.freeConsolePort(used);
    if (port === undefined) return fail("no_free_port", "No free emulator console port between 5554 and 5682.");
    const serial = `emulator-${port}`;
    const args = ["-avd", avd, "-port", String(port), "-no-boot-anim", ...(headless ? ["-no-window"] : [])];
    const emulator = startMobileLongLivedProcess(this.tools.emulator, args, {
      env: { ...this.env, ANDROID_ADB_SERVER_PORT: String(this.tools.adbPort) },
    });
    this.emulators.set(serial, { avd, process: emulator });
    this.names.set(serial, avd);
    const booted = await this.waitForBoot(serial, emulator, options);
    if (!booted.ok) {
      await emulator.stop();
      this.emulators.delete(serial);
      return booted;
    }
    return ok({ id: serial, name: avd.replace(/_/gu, " "), alreadyRunning: false });
  }

  private async waitForBoot(serial: string, emulator: MobileLongLivedProcess, options: Options): Promise<Result<void>> {
    const deadline = Date.now() + LONG_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (options.signal?.aborted) return fail("cancelled", "Booting was cancelled.");
      if (!emulator.isRunning()) {
        return fail("boot_failed", `The emulator exited: ${emulator.output().trim().slice(-2_000) || "no output"}`);
      }
      const run = await this.adb(["-s", serial, "shell", "getprop", "sys.boot_completed"], { ...options, timeoutMs: 10_000 });
      if (run.ok && succeeded(run.value) && run.value.stdout.toString("utf8").trim() === "1") return ok(undefined);
      await sleep(2_000, options.signal);
    }
    return fail("timeout", `${serial} did not finish booting within 180 seconds.`);
  }

  private requireSerial(serial: string): Result<void> {
    return isAndroidEmulatorSerial(serial)
      ? ok(undefined)
      : fail("invalid_request", "device must be an emulator serial such as emulator-5554. Physical devices are not supported.");
  }

  async shutdown(serial: string, options: Options = {}): Promise<Result<void>> {
    const valid = this.requireSerial(serial);
    if (!valid.ok) return valid;
    const run = await this.adb(["-s", serial, "emu", "kill"], options);
    if (!run.ok) return run;
    if (!succeeded(run.value)) return commandFailure("adb emu kill", run.value);
    const owned = this.emulators.get(serial);
    if (owned) {
      await Promise.race([owned.process.exited, sleep(15_000, options.signal)]);
      await owned.process.stop();
      this.emulators.delete(serial);
    }
    this.names.delete(serial);
    return ok(undefined);
  }

  async install(serial: string, apkPath: string, options: Options = {}): Promise<Result<{ output: string }>> {
    const valid = this.requireSerial(serial);
    if (!valid.ok) return valid;
    const isApk = await stat(apkPath).then(
      (info) => info.isFile() && /\.apk$/iu.test(apkPath),
      () => false,
    );
    if (!isApk) return fail("invalid_request", `${apkPath} is not an .apk file.`);
    const run = await this.adb(["-s", serial, "install", "-r", apkPath], { ...options, timeoutMs: LONG_TIMEOUT_MS });
    if (!run.ok) return run;
    const output = run.value.stdout.toString("utf8").trim();
    if (!succeeded(run.value) || !/\bSuccess\b/u.test(output)) return commandFailure("adb install", run.value);
    return ok({ output });
  }

  async launch(serial: string, packageName: string, activity: string | undefined, options: Options = {}) {
    const valid = this.requireSerial(serial);
    if (!valid.ok) return valid;
    if (!isAndroidPackageName(packageName)) return fail("invalid_request", "package is not a package name.");
    if (activity !== undefined && !isAndroidActivityName(activity)) return fail("invalid_request", "activity is not a class name.");
    const command = activity
      ? `am start -W -n ${quoteForDeviceShell(`${packageName}/${activity}`)}`
      : `monkey -p ${quoteForDeviceShell(packageName)} -c android.intent.category.LAUNCHER 1`;
    const run = await this.shell(serial, command, `Launching ${packageName}`, { ...options, timeoutMs: 60_000 });
    if (!run.ok) return run;
    if (/\bError\b|No activities found|does not exist/u.test(run.value)) {
      return fail("launch_failed", `Launching ${packageName} failed: ${run.value.trim().slice(-2_000)}`);
    }
    return ok({ output: run.value.trim() });
  }

  async terminate(serial: string, packageName: string, options: Options = {}): Promise<Result<void>> {
    const valid = this.requireSerial(serial);
    if (!valid.ok) return valid;
    if (!isAndroidPackageName(packageName)) return fail("invalid_request", "package is not a package name.");
    const run = await this.shell(serial, `am force-stop ${quoteForDeviceShell(packageName)}`, `Stopping ${packageName}`, options);
    return run.ok ? ok(undefined) : run;
  }

  async openUrl(serial: string, url: string, options: Options = {}): Promise<Result<void>> {
    const valid = this.requireSerial(serial);
    if (!valid.ok) return valid;
    if (!isMobileDeviceUrl(url)) return fail("invalid_request", "url needs a scheme.");
    const run = await this.shell(serial, `am start -W -a android.intent.action.VIEW -d ${quoteForDeviceShell(url)}`, "Opening the URL", options);
    if (!run.ok) return run;
    return /\bError\b/u.test(run.value) ? fail("open_failed", run.value.trim().slice(-2_000)) : ok(undefined);
  }

  async screenshot(serial: string, options: Options = {}): Promise<Result<MobileDeviceScreenshot>> {
    const valid = this.requireSerial(serial);
    if (!valid.ok) return valid;
    const run = await this.adb(["-s", serial, "exec-out", "screencap", "-p"], { ...options, maxStdoutBytes: IMAGE_OUTPUT_LIMIT });
    if (!run.ok) return run;
    if (!succeeded(run.value)) return commandFailure("adb screencap", run.value);
    if (run.value.stdoutTruncated) return fail("screenshot_too_large", "The screenshot is larger than 24 MiB.");
    const size = readPngSize(run.value.stdout);
    if (!size) return fail("screenshot_failed", "adb did not return a PNG image.");
    return ok({ data: run.value.stdout, mimeType: "image/png", ...size, inputUnitsPerPixel: 1 });
  }

  private async input(serial: string, command: string, what: string, options: Options): Promise<Result<void>> {
    const valid = this.requireSerial(serial);
    if (!valid.ok) return valid;
    const run = await this.shell(serial, `input ${command}`, what, options);
    return run.ok ? ok(undefined) : run;
  }

  tap(serial: string, x: number, y: number, options: Options = {}) {
    return this.input(serial, `tap ${Math.round(x)} ${Math.round(y)}`, "Tap", options);
  }

  swipe(serial: string, from: { x: number; y: number }, to: { x: number; y: number }, durationMs: number, options: Options = {}) {
    const values = [from.x, from.y, to.x, to.y].map((value) => Math.round(value)).join(" ");
    return this.input(serial, `swipe ${values} ${Math.round(durationMs)}`, "Swipe", options);
  }

  typeText(serial: string, text: string, options: Options = {}) {
    return this.input(serial, `text ${encodeAndroidInputText(text)}`, "Typing", options);
  }

  pressKey(serial: string, key: string, options: Options = {}) {
    const code = ANDROID_KEY_EVENTS[key];
    if (!code) return Promise.resolve(fail("invalid_request", `Unknown key ${key}.`));
    return this.input(serial, `keyevent ${code}`, `Pressing ${key}`, options);
  }

  async logs(serial: string, lines: number, filter: string | undefined, options: Options = {}) {
    const valid = this.requireSerial(serial);
    if (!valid.ok) return valid;
    const specs = filter ? filter.split(/\s+/u).filter(Boolean) : [];
    const bad = specs.find((spec) => !LOGCAT_FILTER.test(spec));
    if (bad) return fail("invalid_request", `Invalid logcat filter ${bad}; use tag:level such as MyTag:D or *:S.`);
    // adb logcat runs logcat through the device shell, so each filter is quoted for it.
    const run = await this.adb(["-s", serial, "logcat", "-d", "-t", String(lines), ...specs.map(quoteForDeviceShell)], options);
    if (!run.ok) return run;
    if (!succeeded(run.value)) return commandFailure("adb logcat", run.value);
    const output = lastLines(run.value.stdout.toString("utf8"), lines);
    return ok({ text: output.text, truncated: output.truncated || run.value.stdoutTruncated });
  }

  /** Ends the emulators and the adb server this process started (the watchdog does the same on a crash). */
  async close(): Promise<void> {
    await Promise.all([...this.emulators.values()].map((entry) => entry.process.stop()));
    this.emulators.clear();
    await this.server?.stop();
    this.server = undefined;
  }
}
