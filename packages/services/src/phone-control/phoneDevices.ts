// Phone device adapters of the Local Host (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1706):
// the user-installed `adb` (USB or Android 11+ Wireless debugging) and a user-signed WebDriverAgent
// runner on loopback or a numeric private IPv4 address. Screenshots stay in memory: an observation
// carries only a SHA-256 pixel digest and bounded accessible labels. Nothing is installed or scanned.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  detectMobileDeviceTools,
  runMobileDeviceCommand,
  type MobileCommandResult,
  type MobileDeviceToolEnv,
} from "@orvlet/shared/mobile-devices-node";
import { quoteForDeviceShell, readPngSize } from "@orvlet/shared/mobile-devices";
import {
  isAllowedPhoneNumericAddress,
  parseAndroidLockState,
  parseAndroidUiHierarchy,
  parseWebDriverAgentSource,
  validateAndroidTypedText,
  validateAndroidWirelessPairing,
  validateWebDriverAgentEndpoint,
  type PhoneControlAction,
  type PhoneControlElement,
  type PhonePlatform,
  type PhoneScreenObservation,
} from "@orvlet/shared";

export type PhoneDeviceResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface PhoneDeviceAdapter {
  observe(platform: PhonePlatform, device: string, signal?: AbortSignal): Promise<PhoneDeviceResult<PhoneScreenObservation>>;
  act(
    platform: PhonePlatform,
    device: string,
    action: PhoneControlAction,
    observation: PhoneScreenObservation,
    signal?: AbortSignal,
  ): Promise<PhoneDeviceResult<void>>;
  listAndroidDevices(signal?: AbortSignal): Promise<PhoneDeviceResult<Array<{ serial: string; state: string; model?: string }>>>;
  pairAndroidWireless(input: {
    host: string;
    pairingPort: number;
    connectionPort: number;
    pairingCode: string;
  }): Promise<PhoneDeviceResult<{ serial: string }>>;
}

const TEXT_LIMIT = 2 * 1024 * 1024;
const IMAGE_LIMIT = 24 * 1024 * 1024;
const TIMEOUT_MS = 20_000;

function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 600 ? `…${trimmed.slice(-600)}` : trimmed;
}

function failure(what: string, result: MobileCommandResult): { ok: false; error: string } {
  if (result.spawnError) return { ok: false, error: `${what} could not start: ${result.spawnError}` };
  if (result.timedOut) return { ok: false, error: `${what} did not finish in time.` };
  if (result.cancelled) return { ok: false, error: `${what} was cancelled.` };
  const detail = tail(result.stderr) || tail(result.stdout.toString("utf8"));
  return { ok: false, error: `${what} failed (exit ${result.exitCode ?? result.signal ?? "unknown"})${detail ? `: ${detail}` : "."}` };
}

const ok = (result: MobileCommandResult) => !result.spawnError && !result.timedOut && !result.cancelled && result.exitCode === 0;

/** Parses `adb devices -l`, keeping every serial (USB, Wireless debugging, emulator). */
export function parseAdbDeviceList(text: string): Array<{ serial: string; state: string; model?: string }> {
  const devices: Array<{ serial: string; state: string; model?: string }> = [];
  for (const line of text.split(/\r?\n/u)) {
    const match = /^(\S+)\s+(device|offline|unauthorized|recovery|sideload|bootloader|no permissions)\b(.*)$/u.exec(line.trim());
    if (!match || !/^[A-Za-z0-9._:-]{1,128}$/u.test(match[1]!)) continue;
    const model = /\bmodel:(\S+)/u.exec(match[3] ?? "")?.[1];
    devices.push({ serial: match[1]!, state: match[2]!, ...(model ? { model: model.replace(/_/gu, " ") } : {}) });
  }
  return devices;
}

function center(element: PhoneControlElement): { x: number; y: number } {
  return { x: Math.round(element.bounds.x + element.bounds.width / 2), y: Math.round(element.bounds.y + element.bounds.height / 2) };
}

export function createPhoneDeviceAdapter(options: {
  env?: MobileDeviceToolEnv;
  fetch?: typeof fetch;
  /** Overridable for tests: run one adb command. */
  runAdb?: (args: readonly string[], limits: { maxStdoutBytes: number; signal?: AbortSignal; stdin?: string }) => Promise<MobileCommandResult>;
}): PhoneDeviceAdapter {
  const env = options.env ?? (process.env as MobileDeviceToolEnv);
  const fetchImpl = options.fetch ?? fetch;
  let adbPath: Promise<string | undefined> | undefined;
  const findAdb = () => (adbPath ??= detectMobileDeviceTools({ env }).then((tools) => tools.adb));
  const wdaSessions = new Map<string, string>();

  const runAdb =
    options.runAdb ??
    (async (args: readonly string[], limits: { maxStdoutBytes: number; signal?: AbortSignal; stdin?: string }) => {
      const adb = await findAdb();
      if (!adb) {
        return { exitCode: 127, signal: null, stdout: Buffer.alloc(0), stdoutTruncated: false, stderr: "", timedOut: false, cancelled: false, spawnError: "adb was not found. Install Android platform-tools yourself; Orvlet does not install it." };
      }
      if (limits.stdin !== undefined) return runWithStdin(adb, args, limits.stdin);
      return runMobileDeviceCommand(adb, args, {
        timeoutMs: TIMEOUT_MS,
        maxStdoutBytes: limits.maxStdoutBytes,
        maxStderrBytes: 8 * 1024,
        ...(limits.signal ? { signal: limits.signal } : {}),
        env: process.env,
      });
    });

  const shell = async (serial: string, command: string, what: string, signal?: AbortSignal) => {
    const result = await runAdb(["-s", serial, "shell", command], { maxStdoutBytes: TEXT_LIMIT, ...(signal ? { signal } : {}) });
    return ok(result) ? ({ ok: true, value: result.stdout.toString("utf8") } as const) : failure(what, result);
  };

  const androidObserve = async (serial: string, signal?: AbortSignal): Promise<PhoneDeviceResult<PhoneScreenObservation>> => {
    const lock = await shell(serial, "dumpsys window policy", "Reading the lock state", signal);
    if (!lock.ok) return lock;
    const dump = await runAdb(["-s", serial, "exec-out", "uiautomator", "dump", "/dev/tty"], { maxStdoutBytes: TEXT_LIMIT, ...(signal ? { signal } : {}) });
    if (!ok(dump)) return failure("Reading the screen controls", dump);
    const png = await runAdb(["-s", serial, "exec-out", "screencap", "-p"], { maxStdoutBytes: IMAGE_LIMIT, ...(signal ? { signal } : {}) });
    if (!ok(png) || png.stdoutTruncated) return failure("Reading the screen", png);
    const size = readPngSize(png.stdout);
    const hierarchy = parseAndroidUiHierarchy(dump.stdout.toString("utf8"));
    return {
      ok: true,
      value: {
        sessionId: `adb:${serial}`,
        observationId: randomUUID(),
        capturedAt: Date.now(),
        foregroundApp: hierarchy.foregroundApp || "unknown",
        dimensions: size ?? { width: 0, height: 0 },
        lockState: parseAndroidLockState(lock.value),
        isPasswordScreen: hierarchy.isPasswordScreen,
        // Only the digest is kept; the screenshot bytes are dropped here.
        pixelDigest: createHash("sha256").update(png.stdout).digest("hex"),
        elements: hierarchy.elements,
      },
    };
  };

  const androidAct = async (serial: string, action: PhoneControlAction, observation: PhoneScreenObservation, signal?: AbortSignal): Promise<PhoneDeviceResult<void>> => {
    let command: string;
    if (action.kind === "tap" || action.kind === "type") {
      const target = observation.elements.find((element) => element.id === action.targetId);
      if (!target) return { ok: false, error: "That control is not on the screen." };
      const { x, y } = center(target);
      if (action.kind === "tap") command = `input tap ${x} ${y}`;
      else {
        const checked = validateAndroidTypedText(action.text);
        if (!checked.ok) return { ok: false, error: checked.error };
        command = `input text ${quoteForDeviceShell(action.text.replace(/ /gu, "%s"))}`;
      }
    } else if (action.kind === "swipe") {
      command = `input swipe ${Math.round(action.fromX)} ${Math.round(action.fromY)} ${Math.round(action.toX)} ${Math.round(action.toY)} 300`;
    } else {
      command = `input keyevent ${action.button === "home" ? "KEYCODE_HOME" : "KEYCODE_BACK"}`;
    }
    const result = await shell(serial, command, "The phone action", signal);
    return result.ok ? { ok: true, value: undefined } : result;
  };

  const wda = async (origin: string, path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}) => {
    const response = await fetchImpl(`${origin}${path}`, {
      method: init.method ?? "GET",
      ...(init.body !== undefined ? { body: JSON.stringify(init.body), headers: { "Content-Type": "application/json" } } : {}),
      redirect: "error",
      signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`WebDriverAgent answered ${response.status}.`);
    return (await response.json()) as { value?: unknown; sessionId?: string };
  };

  const wdaSession = async (origin: string, signal?: AbortSignal): Promise<string> => {
    const known = wdaSessions.get(origin);
    if (known) return known;
    const created = await wda(origin, "/session", { method: "POST", body: { capabilities: {} }, ...(signal ? { signal } : {}) });
    const id = created.sessionId ?? (created.value as { sessionId?: string } | undefined)?.sessionId;
    if (!id || !/^[A-Za-z0-9-]{1,128}$/u.test(id)) throw new Error("WebDriverAgent did not open a session.");
    wdaSessions.set(origin, id);
    return id;
  };

  const wdaOrigin = (device: string): PhoneDeviceResult<string> => {
    const checked = validateWebDriverAgentEndpoint(device);
    return checked.ok ? { ok: true, value: checked.origin } : { ok: false, error: checked.error };
  };

  const iphoneObserve = async (device: string, signal?: AbortSignal): Promise<PhoneDeviceResult<PhoneScreenObservation>> => {
    const origin = wdaOrigin(device);
    if (!origin.ok) return origin;
    try {
      const locked = await wda(origin.value, "/wda/locked", signal ? { signal } : {});
      const source = await wda(origin.value, "/source?format=json", signal ? { signal } : {});
      const shot = await wda(origin.value, "/screenshot", signal ? { signal } : {});
      const png = Buffer.from(typeof shot.value === "string" ? shot.value : "", "base64");
      const tree = parseWebDriverAgentSource(source.value);
      return {
        ok: true,
        value: {
          sessionId: `wda:${origin.value}`,
          observationId: randomUUID(),
          capturedAt: Date.now(),
          foregroundApp: tree.foregroundApp || "unknown",
          dimensions: readPngSize(png) ?? { width: 0, height: 0 },
          lockState: locked.value === true ? "locked" : locked.value === false ? "unlocked" : "unknown",
          isPasswordScreen: tree.isPasswordScreen,
          pixelDigest: createHash("sha256").update(png).digest("hex"),
          elements: tree.elements,
        },
      };
    } catch (error) {
      return { ok: false, error: `Reading the iPhone through WebDriverAgent failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  };

  const iphoneAct = async (device: string, action: PhoneControlAction, observation: PhoneScreenObservation, signal?: AbortSignal): Promise<PhoneDeviceResult<void>> => {
    const origin = wdaOrigin(device);
    if (!origin.ok) return origin;
    try {
      const init = signal ? { signal } : {};
      if (action.kind === "navigate") {
        if (action.button === "back") return { ok: false, error: "iPhone has no Back button; tap the app's own back control." };
        await wda(origin.value, "/wda/homescreen", { method: "POST", body: {}, ...init });
        return { ok: true, value: undefined };
      }
      const session = await wdaSession(origin.value, signal);
      if (action.kind === "swipe") {
        await wda(origin.value, `/session/${session}/wda/dragfromtoforduration`, {
          method: "POST",
          body: { fromX: action.fromX, fromY: action.fromY, toX: action.toX, toY: action.toY, duration: 0.3 },
          ...init,
        });
        return { ok: true, value: undefined };
      }
      const target = observation.elements.find((element) => element.id === action.targetId);
      if (!target) return { ok: false, error: "That control is not on the screen." };
      if (action.kind === "tap") {
        await wda(origin.value, `/session/${session}/wda/tap`, { method: "POST", body: center(target), ...init });
      } else {
        await wda(origin.value, `/session/${session}/wda/keys`, { method: "POST", body: { value: [...action.text] }, ...init });
      }
      return { ok: true, value: undefined };
    } catch (error) {
      return { ok: false, error: `The iPhone action through WebDriverAgent failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  };

  return {
    observe: (platform, device, signal) =>
      platform === "android-adb"
        ? androidObserve(device, signal)
        : platform === "iphone-wda"
          ? iphoneObserve(device, signal)
          : Promise.resolve({ ok: false, error: "iPhone Mirroring is not available in this build; use a WebDriverAgent runner." }),
    act: (platform, device, action, observation, signal) =>
      platform === "android-adb"
        ? androidAct(device, action, observation, signal)
        : platform === "iphone-wda"
          ? iphoneAct(device, action, observation, signal)
          : Promise.resolve({ ok: false, error: "iPhone Mirroring is not available in this build; use a WebDriverAgent runner." }),
    async listAndroidDevices(signal) {
      const result = await runAdb(["devices", "-l"], { maxStdoutBytes: 256 * 1024, ...(signal ? { signal } : {}) });
      return ok(result) ? { ok: true, value: parseAdbDeviceList(result.stdout.toString("utf8")) } : failure("adb devices", result);
    },
    async pairAndroidWireless(input) {
      const checked = validateAndroidWirelessPairing(input);
      if (!checked.ok) return { ok: false, error: checked.error };
      if (!isAllowedPhoneNumericAddress(input.host)) return { ok: false, error: "Use the phone's numeric private IPv4 address." };
      // The one-time code goes to adb on stdin only; it is never put in arguments, logs or files.
      const paired = await runAdb(["pair", `${input.host}:${input.pairingPort}`], { maxStdoutBytes: 64 * 1024, stdin: `${input.pairingCode.trim()}\n` });
      if (!ok(paired) || !/Successfully paired/iu.test(paired.stdout.toString("utf8"))) return failure("adb pair", paired);
      const serial = `${input.host}:${input.connectionPort}`;
      const connected = await runAdb(["connect", serial], { maxStdoutBytes: 64 * 1024 });
      if (!ok(connected) || !/connected to/iu.test(connected.stdout.toString("utf8"))) return failure("adb connect", connected);
      return { ok: true, value: { serial } };
    },
  };
}

function runWithStdin(file: string, args: readonly string[], stdin: string): Promise<MobileCommandResult> {
  return new Promise((resolve) => {
    const child = spawn(file, [...args], { stdio: ["pipe", "pipe", "pipe"], env: process.env });
    const out: Buffer[] = [];
    let err = "";
    let bytes = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= 64 * 1024) out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (err.length < 8 * 1024) err += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ exitCode: null, signal: null, stdout: Buffer.alloc(0), stdoutTruncated: false, stderr: "", timedOut: false, cancelled: false, spawnError: error.message });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ exitCode: code, signal, stdout: Buffer.concat(out), stdoutTruncated: bytes > 64 * 1024, stderr: err, timedOut: signal === "SIGKILL", cancelled: false });
    });
    child.stdin.end(stdin);
  });
}
