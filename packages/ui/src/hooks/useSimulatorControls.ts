// Simulator menu, buttons, rotation, screenshots and recordings for the iOS device pane
// (specs/ios-simulator-stream.md, "Device controls and capture", row 1802). Main owns the processes.
import { useCallback, useEffect, useRef, useState } from "react";
import type { SimulatorAppearance, SimulatorPermissionAction, SimulatorPermissionService, SimulatorTextSize, SimulatorToolsState } from "@orvlet/shared/simulator-tools";
import type { SimulatorButton, SimulatorControlRequest, SimulatorControlResult, SimulatorMenuEntry, SimulatorRotation } from "@orvlet/shared/simulator-controls";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

export interface SimulatorControlsState {
  available: boolean;
  menu: SimulatorMenuEntry[] | null;
  recording: boolean;
  /** The folder the user chose, if any; otherwise captures go inside the workspace. */
  folder: string | null;
  /** The file of the last finished capture. */
  savedPath: string | null;
  error: string | null;
  refreshMenu(): void;
  press(button: SimulatorButton): void;
  rotate(direction: SimulatorRotation): void;
  screenshot(): void;
  toggleRecording(): void;
  chooseFolder(): void;
  /** Tools drawer (row 3166): what the device reported last, and the actions that change it and read it back. */
  tools: SimulatorToolsState | null;
  readTools(bundleId?: string): void;
  setAppearance(value: SimulatorAppearance): void;
  setTextSize(value: SimulatorTextSize): void;
  setPermission(bundleId: string, service: SimulatorPermissionService, action: SimulatorPermissionAction): void;
  /** The point the device reported last (null: none yet or the device reports none), and the actions that read or set it. */
  location: { latitude: number; longitude: number } | null;
  readLocation(): void;
  setLocation(latitude: number, longitude: number): void;
}

export function useSimulatorControls(udid: string, workspacePath: string): SimulatorControlsState {
  const platform = useOptionalPlatform();
  const controls = platform?.simulatorControls;
  const [menu, setMenu] = useState<SimulatorMenuEntry[] | null>(null);
  const [recording, setRecording] = useState(false);
  const [folder, setFolder] = useState<string | null>(null);
  const [savedPath, setSavedPath] = useState<string | null>(null);
  const [tools, setTools] = useState<SimulatorToolsState | null>(null);
  const [location, setLocationState] = useState<{ latitude: number; longitude: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const recordingRef = useRef(false);
  const busyRef = useRef(false);
  const scopeRef = useRef({});

  // A different device or workspace is a different pane lifetime: nothing carries over.
  useEffect(() => {
    const scope = {};
    scopeRef.current = scope;
    recordingRef.current = false;
    busyRef.current = false;
    setRecording(false);
    setSavedPath(null);
    setTools(null);
    setLocationState(null);
    setError(null);
    return () => {
      // The recording belongs to Main; leaving the pane finishes it so no movie keeps growing unseen.
      if (recordingRef.current) void controls?.control({ kind: "record-stop", udid }).catch(() => undefined);
      if (scopeRef.current === scope) scopeRef.current = {};
    };
  }, [controls, udid, workspacePath]);

  const run = useCallback(async (request: SimulatorControlRequest): Promise<(SimulatorControlResult & { ok: true }) | undefined> => {
    if (!controls) return undefined;
    const scope = scopeRef.current;
    try {
      const result = await controls.control(request);
      if (scopeRef.current !== scope) return undefined;
      if (!result.ok) {
        setError(result.message);
        return undefined;
      }
      setError(null);
      return result;
    } catch (failure) {
      logger.warn("[simulator-controls] request failed", failure);
      if (scopeRef.current === scope) setError(failure instanceof Error ? failure.message : String(failure));
      return undefined;
    }
  }, [controls]);

  const refreshMenu = useCallback(() => {
    if (!controls) return;
    void controls.menu().then((result) => setMenu(result.ok ? result.devices : []), () => setMenu([]));
  }, [controls]);

  const applyTools = (request: SimulatorControlRequest) => void run(request).then((result) => { if (result?.tools) setTools(result.tools); });
  const where = folder ? { workspacePath, folder } : { workspacePath };
  return {
    available: Boolean(controls),
    menu,
    recording,
    folder,
    savedPath,
    error,
    refreshMenu,
    press: (button) => void run({ kind: "button", udid, button }),
    rotate: (direction) => void run({ kind: "rotate", udid, direction }),
    screenshot: () => void run({ kind: "screenshot", udid, ...where }).then((result) => { if (result) setSavedPath(result.path ?? null); }),
    toggleRecording: () => {
      if (busyRef.current) return;
      busyRef.current = true;
      const starting = !recordingRef.current;
      void run(starting ? { kind: "record-start", udid, ...where } : { kind: "record-stop", udid })
        .then((result) => {
          if (!result) return;
          recordingRef.current = starting;
          setRecording(starting);
          if (!starting) setSavedPath(result.path ?? null);
        })
        .finally(() => { busyRef.current = false; });
    },
    tools,
    readTools: (bundleId) => applyTools({ kind: "tools-read", udid, ...(bundleId ? { bundleId } : {}) }),
    setAppearance: (value) => applyTools({ kind: "tools-appearance", udid, value }),
    setTextSize: (value) => applyTools({ kind: "tools-text-size", udid, value }),
    setPermission: (bundleId, service, action) => applyTools({ kind: "tools-permission", udid, bundleId, service, action }),
    location,
    readLocation: () => void run({ kind: "tools-location-read", udid }).then((result) => { if (result) setLocationState(result.location ?? null); }),
    setLocation: (latitude, longitude) => void run({ kind: "tools-location-set", udid, latitude, longitude }).then((result) => { if (result?.location) setLocationState(result.location); }),
    chooseFolder: () => {
      void platform?.selectDirectory?.().then((chosen) => { if (chosen) setFolder(chosen); }, () => undefined);
    },
  };
}
