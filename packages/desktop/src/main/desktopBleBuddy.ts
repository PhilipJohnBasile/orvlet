// Hardware buddy over Bluetooth LE (specs/ble-hardware-buddy.md): Main owns the helper process and
// the device state. The helper starts only after the user turned the buddy on and scans, or on
// startup when a device was chosen before; the first start is when macOS asks for Bluetooth. The
// agent status comes from the companion summary Main already combines from every main window.
// A Bluetooth device is not authenticated, so its buttons only show Orvlet or the task that needs
// attention; they never approve or deny. Electron-free: the process is injected.
import type { CompanionSummary } from "@orvlet/shared/companion-pet";
import type { BleBuddyState } from "@orvlet/shared/ble-buddy";

export interface BuddyProcess {
  write(line: string): void;
  onLine(listener: (line: string) => void): void;
  onExit(listener: (code: number | null) => void): void;
  kill(): void;
}

export type BuddyButtonAction = "open" | "show";

export function createBleBuddy(deps: {
  helperPath: () => string | null;
  spawn: (path: string) => BuddyProcess;
  onButton: (action: BuddyButtonAction) => void;
  /** The user connected a device: Main saves its id so the buddy reconnects at the next start. */
  onDeviceChosen: (id: string) => void;
  logger?: { info: (message: string) => void; warn: (message: string) => void };
}) {
  let enabled = false;
  let savedDeviceId: string | null = null;
  let process: BuddyProcess | null = null;
  let bluetooth: string | null = null;
  let scanning = false;
  let devices: BleBuddyState["devices"] = [];
  let connected: BleBuddyState["connected"] = null;
  let problem: string | null = null;
  let lastStatus: string | null = null;

  function state(): BleBuddyState {
    return {
      supported: true,
      helperAvailable: deps.helperPath() !== null,
      enabled,
      bluetooth,
      scanning,
      devices: [...devices],
      connected,
      ...(problem ? { problem } : {}),
    };
  }

  function handleLine(line: string): void {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    switch (event["event"]) {
      case "state":
        bluetooth = typeof event["bluetooth"] === "string" ? event["bluetooth"] : null;
        if (bluetooth === "unauthorized") {
          problem =
            "Bluetooth access was not allowed. Allow Orvlet in System Settings → Privacy & Security → Bluetooth.";
          scanning = false;
          connected = null;
        } else if (bluetooth === "poweredOff") {
          problem = "Bluetooth is off.";
          scanning = false;
          connected = null;
        } else if (bluetooth === "unsupported") {
          problem = "Bluetooth is not supported on this Mac.";
          scanning = false;
          connected = null;
        } else if (bluetooth === "poweredOn") {
          problem = null;
        }
        return;
      case "device": {
        const id = String(event["id"] ?? "");
        if (!id) return;
        const entry = {
          id,
          name: String(event["name"] ?? "Orvlet Buddy").slice(0, 64),
          rssi: Number(event["rssi"] ?? 0),
        };
        devices = [...devices.filter((device) => device.id !== id), entry].slice(-20);
        return;
      }
      case "scan-done":
        scanning = false;
        return;
      case "connected":
        connected = {
          id: String(event["id"] ?? ""),
          name: String(event["name"] ?? "Orvlet Buddy").slice(0, 64),
        };
        problem = null;
        deps.logger?.info("[ble-buddy] connected");
        if (lastStatus) process?.write(lastStatus);
        return;
      case "disconnected":
        connected = null;
        return;
      case "button": {
        const action = event["action"];
        if (!connected) return;
        // Only non-privileged actions; anything else (an old firmware's approve/deny) is ignored.
        if (action === "open" || action === "show") deps.onButton(action);
        else deps.logger?.warn("[ble-buddy] ignored a button that is not open or show");
        return;
      }
      case "error":
        problem = String(event["message"] ?? "The buddy helper reported an error.").slice(0, 300);
        return;
    }
  }

  function ensureProcess(): BuddyProcess | null {
    if (process) return process;
    const path = deps.helperPath();
    if (!path) {
      problem = "This build does not include the hardware buddy helper.";
      return null;
    }
    const child = deps.spawn(path);
    process = child;
    child.onLine((line) => {
      // stop() clears the active child before closing it. Its buffered stdout must not
      // mutate a later session or invoke a hardware action after disable/restart.
      if (process === child) handleLine(line);
    });
    child.onExit(() => {
      if (process === child) {
        process = null;
        connected = null;
        scanning = false;
      }
    });
    return child;
  }

  function stop(): void {
    if (!process) return;
    const child = process;
    process = null;
    try {
      child.write(JSON.stringify({ cmd: "quit" }));
    } catch {
      // The process may already be gone.
    }
    child.kill();
    connected = null;
    scanning = false;
    devices = [];
    bluetooth = null;
  }

  return {
    state,
    applySettings(next: { enabled: boolean; deviceId?: string | null }): void {
      enabled = next.enabled;
      savedDeviceId = next.deviceId ?? null;
      if (!enabled) {
        stop();
        return;
      }
      // A device chosen before reconnects without a new scan.
      if (savedDeviceId && !connected)
        ensureProcess()?.write(JSON.stringify({ cmd: "connect", id: savedDeviceId }));
    },
    scan(): BleBuddyState {
      if (!enabled) return state();
      const child = ensureProcess();
      if (child) {
        scanning = true;
        devices = [];
        child.write(JSON.stringify({ cmd: "scan", seconds: 10 }));
      }
      return state();
    },
    connect(id: string): BleBuddyState {
      if (!enabled || !devices.some((device) => device.id === id)) return state();
      ensureProcess()?.write(JSON.stringify({ cmd: "connect", id }));
      savedDeviceId = id;
      deps.onDeviceChosen(id);
      return state();
    },
    disconnect(): BleBuddyState {
      process?.write(JSON.stringify({ cmd: "disconnect" }));
      connected = null;
      return state();
    },
    /** The combined agent state changed; the device shows it while connected. */
    pushSummary(summary: CompanionSummary): void {
      lastStatus = JSON.stringify({
        cmd: "status",
        mood: summary.mood,
        running: summary.running,
        needsYou: summary.needsYou,
        title: summary.focus?.title ?? "",
      });
      if (connected) process?.write(lastStatus);
    },
    dispose(): void {
      stop();
    },
  };
}
