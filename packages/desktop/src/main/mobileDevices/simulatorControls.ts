/**
 * iOS Simulator device controls and capture for the device pane (specs/ios-simulator-stream.md,
 * "Device controls and capture", row 1802). Main owns the native processes: every simctl call goes
 * through the injectable `SimulatorControlPort`, so the rules below are tested with a fake and no
 * simulator. It keeps only the recordings in progress (one per device) and never task state.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSimulatorLocation } from "./simulatorLocationProbe.js";
import {
  parseSimulatorMenu,
  simulatorCaptureDirectory,
  simulatorCaptureFileName,
  validateSimulatorControlRequest,
  type SimulatorButton,
  type SimulatorControlResult,
  type SimulatorMenuResult,
  type SimulatorRotation,
} from "@orvlet/shared/simulator-controls";
import {
  parseAppearance,
  parseListApps,
  parseTextSize,
  permissionsFromRows,
  type SimulatorPermissionAction,
  type SimulatorPermissionService,
  type SimulatorToolsState,
} from "@orvlet/shared/simulator-tools";
import { captureSimulatorScreenshot, detectMobileDeviceTools, runMobileDeviceCommand } from "@orvlet/shared/mobile-devices-node";

export interface SimulatorRecording {
  /** Finishes the movie file and resolves when it is written; rejects when it could not be. */
  stop(): Promise<void>;
}

export interface SimulatorControlPort {
  /** The JSON of `simctl list devices -j`. */
  listDevices(): Promise<string>;
  pressButton(udid: string, button: SimulatorButton): Promise<void>;
  rotate(udid: string, direction: SimulatorRotation): Promise<void>;
  /** Writes a PNG of the device screen to `file`. */
  screenshot(udid: string, file: string): Promise<void>;
  startRecording(udid: string, file: string): Promise<SimulatorRecording>;
  /** `simctl ui <udid> <option> [value]`: prints the value when none is given. */
  ui(udid: string, option: "appearance" | "content_size", value?: string): Promise<string>;
  /** `simctl listapps <udid>` output. */
  listApps(udid: string): Promise<string>;
  /** `simctl privacy <udid> <action> <service> <bundleId>`. */
  privacy(udid: string, action: SimulatorPermissionAction, service: SimulatorPermissionService, bundleId: string): Promise<void>;
  /** The device's permission records for one app (service name and auth value). */
  permissionRows(udid: string, bundleId: string): Promise<Array<{ service: string; auth_value: number }>>;
  /** `simctl location <udid> set <lat>,<lon>`. */
  setLocation(udid: string, latitude: number, longitude: number): Promise<void>;
  /** The point the device itself reports (CoreLocation, through the location probe); null when it reports none. */
  readLocation(udid: string): Promise<{ latitude: number; longitude: number } | null>;
}

export interface SimulatorControls {
  menu(): Promise<SimulatorMenuResult>;
  /** Validates untrusted input, then acts. A refusal is a result, never a throw. */
  control(request: unknown): Promise<SimulatorControlResult>;
  dispose(): Promise<void>;
}

export function createSimulatorControls(options: {
  port: SimulatorControlPort;
  now?: () => Date;
  ensureDirectory?: (dir: string) => Promise<void>;
  logger?: { warn(message: string): void };
}): SimulatorControls {
  const { port } = options;
  const now = options.now ?? (() => new Date());
  const ensureDirectory = options.ensureDirectory ?? (async (dir: string) => void (await mkdir(dir, { recursive: true })));
  const recordings = new Map<string, { recording: SimulatorRecording; path: string }>();

  const fail = (code: string, error: unknown, fallback: string): { ok: false; code: string; message: string } => {
    options.logger?.warn(`[simulator-controls] ${code}`);
    return { ok: false, code, message: error instanceof Error && error.message ? error.message : fallback };
  };

  async function deviceName(udid: string): Promise<string> {
    try {
      return parseSimulatorMenu(await port.listDevices()).find((entry) => entry.udid === udid)?.name ?? "device";
    } catch {
      return "device";
    }
  }

  async function capturePath(udid: string, request: { workspacePath: string; folder?: string }, kind: "screenshot" | "recording"): Promise<string> {
    const dir = simulatorCaptureDirectory(request);
    await ensureDirectory(dir);
    return join(dir, simulatorCaptureFileName(await deviceName(udid), now(), kind));
  }

  /** Reads each value back from the device. A value the device does not report stays null (its control is hidden). */
  async function readTools(udid: string, bundleId?: string): Promise<SimulatorToolsState> {
    const [appearance, textSize, apps] = await Promise.all([
      port.ui(udid, "appearance").then(parseAppearance, () => null),
      port.ui(udid, "content_size").then(parseTextSize, () => null),
      port.listApps(udid).then(parseListApps, () => []),
    ]);
    const chosen = bundleId && apps.some((app) => app.bundleId === bundleId) ? bundleId : null;
    const permissions = chosen ? permissionsFromRows(await port.permissionRows(udid, chosen).catch(() => [])) : {};
    return { appearance, textSize, apps, permissions, bundleId: chosen };
  }

  return {
    async menu() {
      try {
        return { ok: true, devices: parseSimulatorMenu(await port.listDevices()) };
      } catch (error) {
        return fail("menu_failed", error, "The simulator list could not be read.");
      }
    },
    async control(raw) {
      const validated = validateSimulatorControlRequest(raw);
      if (!validated.ok) return validated;
      const request = validated.request;
      try {
        switch (request.kind) {
          case "button":
            await port.pressButton(request.udid, request.button);
            return { ok: true };
          case "rotate":
            await port.rotate(request.udid, request.direction);
            return { ok: true };
          case "screenshot": {
            const path = await capturePath(request.udid, request, "screenshot");
            await port.screenshot(request.udid, path);
            return { ok: true, path };
          }
          case "record-start": {
            if (recordings.has(request.udid)) return { ok: false, code: "already_recording", message: "This simulator is already being recorded." };
            const path = await capturePath(request.udid, request, "recording");
            // Claim the slot before the awaited start so a second start cannot race past the check.
            const slot = { recording: { stop: async () => undefined } as SimulatorRecording, path };
            recordings.set(request.udid, slot);
            try {
              slot.recording = await port.startRecording(request.udid, path);
            } catch (error) {
              recordings.delete(request.udid);
              throw error;
            }
            return { ok: true, path };
          }
          case "tools-read":
            return { ok: true, tools: await readTools(request.udid, request.bundleId) };
          case "tools-appearance": {
            await port.ui(request.udid, "appearance", request.value);
            const tools = await readTools(request.udid);
            if (tools.appearance !== request.value) return { ok: false, code: "tools_not_applied", message: "The device did not report the appearance you chose." };
            return { ok: true, tools };
          }
          case "tools-text-size": {
            await port.ui(request.udid, "content_size", request.value);
            const tools = await readTools(request.udid);
            if (tools.textSize !== request.value) return { ok: false, code: "tools_not_applied", message: "The device did not report the text size you chose." };
            return { ok: true, tools };
          }
          case "tools-location-read":
            return { ok: true, location: await port.readLocation(request.udid) };
          case "tools-location-set": {
            await port.setLocation(request.udid, request.latitude, request.longitude);
            const location = await port.readLocation(request.udid);
            // CoreLocation rounds a little; the device must report the point we set to about a metre.
            if (!location || Math.abs(location.latitude - request.latitude) > 1e-4 || Math.abs(location.longitude - request.longitude) > 1e-4) {
              return { ok: false, code: "tools_not_applied", message: "The device did not report the location you set." };
            }
            return { ok: true, location };
          }
          case "tools-permission": {
            await port.privacy(request.udid, request.action, request.service, request.bundleId);
            const want = request.action === "grant" ? "allowed" : request.action === "revoke" ? "denied" : "ask";
            // The device writes its permission record a moment after simctl returns.
            let tools = await readTools(request.udid, request.bundleId);
            for (let attempt = 0; attempt < 8 && tools.permissions[request.service] !== want; attempt += 1) {
              await new Promise((resolve) => setTimeout(resolve, 400));
              tools = await readTools(request.udid, request.bundleId);
            }
            if (tools.permissions[request.service] !== want) return { ok: false, code: "tools_not_applied", message: "The device did not report the permission you chose." };
            return { ok: true, tools };
          }
          case "record-stop": {
            const active = recordings.get(request.udid);
            if (!active) return { ok: false, code: "not_recording", message: "This simulator is not being recorded." };
            recordings.delete(request.udid);
            await active.recording.stop();
            return { ok: true, path: active.path };
          }
        }
      } catch (error) {
        return fail(`${request.kind.replace("-", "_")}_failed`, error, "The simulator did not accept the request.");
      }
    },
    async dispose() {
      const active = [...recordings.values()];
      recordings.clear();
      await Promise.all(active.map((entry) => entry.recording.stop().catch(() => undefined)));
    },
  };
}

const SIMCTL_TIMEOUT_MS = 15_000;
const RECORDING_FINISH_TIMEOUT_MS = 15_000;

async function simctlPath(): Promise<string> {
  const tools = await detectMobileDeviceTools();
  if (!tools.simctl) throw new Error("simctl (Xcode) was not found.");
  return tools.simctl;
}

/**
 * The real port. simctl has no command for hardware buttons or rotation, so those report that
 * honestly instead of pretending; a host that can press them injects its own port.
 */
export function createSimctlControlPort(): SimulatorControlPort {
  return {
    async listDevices() {
      const result = await runMobileDeviceCommand(await simctlPath(), ["list", "devices", "-j"], { timeoutMs: SIMCTL_TIMEOUT_MS, maxStdoutBytes: 4 * 1024 * 1024 });
      if (result.exitCode !== 0) throw new Error("simctl list failed.");
      return result.stdout.toString("utf8");
    },
    async pressButton() {
      throw new Error("Hardware buttons are not available through simctl in this version.");
    },
    async rotate() {
      throw new Error("Rotation is not available through simctl in this version.");
    },
    async ui(udid, option, value) {
      const result = await runMobileDeviceCommand(await simctlPath(), ["ui", udid, option, ...(value ? [value] : [])], { timeoutMs: SIMCTL_TIMEOUT_MS, maxStdoutBytes: 4096 });
      if (result.exitCode !== 0) throw new Error("The simulator did not accept that setting. Boot it first.");
      return result.stdout.toString("utf8");
    },
    async listApps(udid) {
      const result = await runMobileDeviceCommand(await simctlPath(), ["listapps", udid], { timeoutMs: SIMCTL_TIMEOUT_MS, maxStdoutBytes: 4 * 1024 * 1024 });
      if (result.exitCode !== 0) throw new Error("The app list could not be read.");
      return result.stdout.toString("utf8");
    },
    async privacy(udid, action, service, bundleId) {
      const result = await runMobileDeviceCommand(await simctlPath(), ["privacy", udid, action, service, bundleId], { timeoutMs: SIMCTL_TIMEOUT_MS, maxStdoutBytes: 4096 });
      if (result.exitCode !== 0) throw new Error("The simulator did not accept that permission change.");
    },
    async permissionRows(udid, bundleId) {
      // The device's own permission database; read-only, and the bundle id was validated by the request.
      const home = await runMobileDeviceCommand(await simctlPath(), ["getenv", udid, "HOME"], { timeoutMs: SIMCTL_TIMEOUT_MS, maxStdoutBytes: 4096 });
      const dataDir = home.exitCode === 0 ? home.stdout.toString("utf8").trim() : "";
      if (!dataDir.startsWith("/")) throw new Error("The device's data folder could not be found.");
      const database = join(dataDir, "Library", "TCC", "TCC.db");
      const result = await runMobileDeviceCommand("/usr/bin/sqlite3", ["-readonly", "-json", database, `select service, auth_value from access where client='${bundleId}'`], { timeoutMs: SIMCTL_TIMEOUT_MS, maxStdoutBytes: 64 * 1024 });
      if (result.exitCode !== 0) throw new Error("The permissions could not be read.");
      const text = result.stdout.toString("utf8").trim();
      return text ? (JSON.parse(text) as Array<{ service: string; auth_value: number }>) : [];
    },
    async setLocation(udid, latitude, longitude) {
      const result = await runMobileDeviceCommand(await simctlPath(), ["location", udid, "set", `${latitude},${longitude}`], { timeoutMs: SIMCTL_TIMEOUT_MS, maxStdoutBytes: 4096 });
      if (result.exitCode !== 0) throw new Error("The simulator did not accept that location. Boot it first.");
    },
    async readLocation(udid) {
      return readSimulatorLocation(await simctlPath(), udid, join(tmpdir(), "orvlet-simulator-location-probe"));
    },
    async screenshot(udid, file) {
      const shot = await captureSimulatorScreenshot(await simctlPath(), udid, "png", { timeoutMs: SIMCTL_TIMEOUT_MS, maxBytes: 64 * 1024 * 1024 });
      if (!shot.ok) throw new Error(shot.message);
      const { writeFile } = await import("node:fs/promises");
      await writeFile(file, shot.data, { flag: "wx" });
    },
    async startRecording(udid, file) {
      const child: ChildProcess = spawn(await simctlPath(), ["io", udid, "recordVideo", "--codec=h264", file], { stdio: "ignore" });
      const exited = new Promise<number | null>((resolve) => {
        child.once("error", () => resolve(null));
        child.once("exit", (code) => resolve(code));
      });
      // A recording that dies at once (shut-down device) must fail the start, not look started.
      const early = await Promise.race([exited, new Promise<"running">((resolve) => setTimeout(() => resolve("running"), 500))]);
      if (early !== "running") throw new Error("simctl could not start the recording.");
      return {
        async stop() {
          // simctl finishes the movie on SIGINT.
          child.kill("SIGINT");
          const timer = setTimeout(() => child.kill("SIGKILL"), RECORDING_FINISH_TIMEOUT_MS);
          await exited;
          clearTimeout(timer);
          if ((await stat(file).then((info) => info.size, () => 0)) <= 0) throw new Error("The recording file is empty.");
        },
      };
    },
  };
}
