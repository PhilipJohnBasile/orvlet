// SPDX-License-Identifier: Apache-2.0
/* eslint-disable max-lines -- the game-engine bar keeps create/build/play and the extras controls in one surface so state ownership stays singular. */
// Copyright 2026 Orvlet contributors.
// Game engine mode on the design canvas (specs/game-engine-mode.md, rows 2845, 2848, 2849, 2876,
// 2879, 2883, 2887): create a game project, pick its target, run the hardware check, build with the
// local toolchain, play in the browser pane, record and verify replays, save through the target's
// save media, toggle CRT and mods, export a static site and read the run log.
import { WindowOverlay } from "@/components/ui/window-overlay.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { Button } from "@/components/ui/button.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import {
  DEFAULT_GAME_ACCESSIBILITY,
  GAME_ACCESSIBILITY_PALETTES,
  GAME_HARDWARE_PROFILES,
  GAME_TARGETS,
  GAME_RUN_STATES,
  type GameAccessibility,
  type GameBuildRecord,
  type GameConstraintResult,
  type GameDebuggerView,
  type GameEditorView,
  type GameEngineEditorView,
  type GameEngineRequest,
  type GameEngineResponse,
  type GameNetplayReport,
  type GamePerformanceSample,
  type GamePlaytestReport,
  type GamePortMatrix,
  type GameProject,
  type GameReleaseKit,
  type GameReplayResult,
  type GameStoreKit,
  type GameToolchainView,
} from "@orvlet/shared/game-engine-mode";
import { fieldClass } from "./MovieControls.js";

type View = Extract<GameEngineResponse, { kind: "status" }>;
const ACTIVE_RUN = new Set<string>(GAME_RUN_STATES.slice(0, 2));

interface GuestStatus {
  renderer?: string | null;
  frames?: number;
  fps?: number;
  score?: number;
  frame?: number;
  onGround?: boolean;
  restored?: boolean;
  crt?: boolean;
  mods?: string[];
  saveBackend?: string;
  saveCapacity?: number;
  audio?: string;
  apu?: { chip?: string; chipLabel?: string; driver?: string; samplesRendered?: number; rms?: number; channels?: Record<string, { enabled?: boolean }>; mode?: string; track?: string };
  accessibility?: GameAccessibility;
  level?: { name?: string; digest?: number; tiles?: number; gems?: number; width?: number; height?: number; tileSize?: number };
  atlas?: { entries?: number; width?: number; height?: number } | null;
  caption?: string;
  players?: number;
  over?: boolean;
  message?: string;
  savedReplayId?: string;
  agent?: { active?: boolean; report?: GamePlaytestReport; findings?: number };
}

function violationText(violation: GameConstraintResult["violations"][number]): string {
  return `${violation.rule}: ${violation.message}${violation.asset ? ` [${violation.asset}]` : ""}${violation.frame ? ` (${violation.frame})` : ""}`;
}

export function GameEngineBar({ tab }: { tab: ArtifactSidePaneTab }) {
  const { artifactService } = useWorkspaceServices(tab.workspacePath, tab.remoteSessionId, tab.workspaceIdentity);
  const scope = useMemo(
    () => ({ taskId: tab.taskId, workspacePath: tab.workspacePath, ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}) }),
    [tab.taskId, tab.workspacePath, tab.workspaceIdentity],
  );
  const [busy, setBusy] = useState(false);
  const [projects, setProjects] = useState<GameProject[]>([]);
  const [toolchains, setToolchains] = useState<GameToolchainView[]>([]);
  const [projectId, setProjectId] = useState("");
  const [project, setProject] = useState<GameProject | null>(null);
  const [name, setName] = useState("Star Runner");
  const [target, setTarget] = useState("web");
  const [profile, setProfile] = useState("none");
  const [renderer, setRenderer] = useState<"auto" | "webgpu" | "webgl2">("auto");
  const [checked, setChecked] = useState<GameConstraintResult | null>(null);
  const [build, setBuild] = useState<GameBuildRecord | null>(null);
  const [playUrl, setPlayUrl] = useState("");
  const [frameNonce, setFrameNonce] = useState(0);
  const [crt, setCrt] = useState(false);
  const [modsEnabled, setModsEnabled] = useState(false);
  const [runId, setRunId] = useState("");
  const [running, setRunning] = useState(false);
  const [guest, setGuest] = useState<GuestStatus | null>(null);
  const [replayResults, setReplayResults] = useState<GameReplayResult[]>([]);
  const [replayCount, setReplayCount] = useState(0);
  const [log, setLog] = useState<{ path: string; text: string } | null>(null);
  const [saveNote, setSaveNote] = useState("");
  const [exportNote, setExportNote] = useState("");
  const [assetsNote, setAssetsNote] = useState("");
  const [editor, setEditor] = useState<GameEditorView | null>(null);
  const [playtest, setPlaytest] = useState<GamePlaytestReport | null>(null);
  const [playtestNote, setPlaytestNote] = useState("");
  const [nativeNote, setNativeNote] = useState("");
  const [iosNote, setIosNote] = useState("");
  const [tvosNote, setTvosNote] = useState("");
  const [androidNote, setAndroidNote] = useState("");
  const [perfNote, setPerfNote] = useState("");
  const [releaseNote, setReleaseNote] = useState("");
  const [storeNote, setStoreNote] = useState("");
  const [portMatrix, setPortMatrix] = useState<GamePortMatrix | null>(null);
  const [portNote, setPortNote] = useState("");
  const [netplay, setNetplay] = useState<GameNetplayReport | null>(null);
  const [netplayNote, setNetplayNote] = useState("");
  const [accessibility, setAccessibility] = useState<GameAccessibility>(DEFAULT_GAME_ACCESSIBILITY);
  const accessibilityRef = useRef<GameAccessibility>(DEFAULT_GAME_ACCESSIBILITY);
  const [coop, setCoop] = useState(false);
  const [debuggerSource, setDebuggerSource] = useState("console/game.asm");
  const [debuggerView, setDebuggerView] = useState<GameDebuggerView | null>(null);
  const [engineDir, setEngineDir] = useState("native/ember-run");
  const [engineEditor, setEngineEditor] = useState<GameEngineEditorView | null>(null);
  const available = Boolean(artifactService?.gameEngine);

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const call = useCallback(
    async <T extends GameEngineResponse>(request: GameEngineRequest, quiet = false): Promise<T | null> => {
      if (!artifactService?.gameEngine) return null;
      setBusy(true);
      try {
        return (await artifactService.gameEngine({ ...scope, request })) as T;
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        logger.warn("[game-engine] request failed", { kind: request.kind });
        if (!quiet) toast(text, { variant: "warning" });
        return null;
      } finally {
        setBusy(false);
      }
    },
    [artifactService, scope],
  );

  const refresh = useCallback(async () => {
    const status = await call<View>({ kind: "status" }, true);
    if (!status) return;
    setProjects(status.projects);
    setToolchains(status.toolchains);
    setProjectId((current) => current || status.projects[0]?.id || "");
  }, [call]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!projectId) {
      setProject(null);
      return;
    }
    void call<Extract<GameEngineResponse, { kind: "project" }>>({ kind: "read", projectId }, true).then((response) => {
      if (!response) return;
      setProject(response.project);
      setTarget(response.project.target);
      setProfile(response.project.hardwareProfile);
      setRunning(response.project.lastRun ? ACTIVE_RUN.has(response.project.lastRun.state) : false);
      setRunId(response.project.lastRun?.runId ?? "");
      setPlayUrl(response.project.lastRun?.url ?? "");
      setModsEnabled(response.project.mods.length > 0);
      accessibilityRef.current = response.project.accessibility ?? DEFAULT_GAME_ACCESSIBILITY;
      setAccessibility(accessibilityRef.current);
      setCoop(response.project.localCoop === true);
    });
  }, [call, projectId]);

  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const pending = useRef(new Map<string, (value: unknown) => void>());
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; id?: string; result?: unknown; error?: string } | null;
      if (!data || data.type !== "orvlet-game-result" || typeof data.id !== "string") return;
      const resolve = pending.current.get(data.id);
      if (!resolve) return;
      pending.current.delete(data.id);
      resolve(data.error ? null : data.result);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  // The game runs cross-origin in its own loopback frame, so the two sides speak a tiny postMessage
  // command protocol; the frame never gets access to the app page.
  const guestCall = useCallback(
    (command: string, args?: unknown): Promise<unknown> =>
      new Promise((resolve) => {
        const frame = frameRef.current?.contentWindow;
        if (!frame || !playUrl) {
          resolve(null);
          return;
        }
        const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const timer = setTimeout(() => {
          pending.current.delete(id);
          resolve(null);
        }, 5000);
        pending.current.set(id, (value) => {
          clearTimeout(timer);
          resolve(value);
        });
        frame.postMessage({ type: "orvlet-game-command", id, command, args }, new URL(playUrl).origin);
      }),
    [playUrl],
  );

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      void guestCall("status").then((status) => {
        if (status && typeof status === "object") setGuest(status as GuestStatus);
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [guestCall, running]);

  // Give the game frame keyboard focus as soon as it starts, so remapped keys reach the guest.
  useEffect(() => {
    if (!running || !playUrl) return;
    const timer = setTimeout(() => frameRef.current?.focus(), 500);
    return () => clearTimeout(timer);
  }, [running, playUrl]);

  const create = async () => {
    const chosenProfile = target === "console-style" && profile === "none" ? "gameboy-dmg" : profile;
    const response = await call<Extract<GameEngineResponse, { kind: "project" }>>({ kind: "create", name: name.trim() || "Star Runner", target: target as GameProject["target"], hardwareProfile: chosenProfile });
    if (!response) return;
    setProject(response.project);
    setProjectId(response.project.id);
    setTarget(response.project.target);
    setProfile(response.project.hardwareProfile);
    await refresh();
  };

  const selectTarget = async (next: string, nextProfile?: string) => {
    setTarget(next);
    if (!project) return;
    const chosenProfile = nextProfile ?? (next === "console-style" ? "gameboy-dmg" : "none");
    setProfile(chosenProfile);
    const response = await call<Extract<GameEngineResponse, { kind: "project" }>>({ kind: "selectTarget", projectId: project.id, target: next as GameProject["target"], hardwareProfile: chosenProfile });
    if (response) setProject(response.project);
  };

  const check = async () => {
    if (!project) return;
    const response = await call<Extract<GameEngineResponse, { kind: "check" }>>({ kind: "check", projectId: project.id });
    if (response) setChecked(response.result);
  };

  const buildGame = async () => {
    if (!project) return;
    const response = await call<Extract<GameEngineResponse, { kind: "build" }>>({ kind: "build", projectId: project.id });
    if (!response) return;
    setBuild(response.result);
    setProject(response.project);
    if (response.result.ok) toast("Build ready.", { variant: "info" });
  };

  const play = async () => {
    if (!project) return;
    const response = await call<Extract<GameEngineResponse, { kind: "play" }>>({ kind: "play", projectId: project.id, renderer });
    if (!response) return;
    setProject(response.project);
    if (!response.view.url) {
      const native = response.view.native;
      setRunning(false);
      setPlayUrl("");
      setSaveNote(native ? `Native app ran: ${native.frames} frames, ${native.renderer}, ${native.fps} fps from ${native.selfTestPath}` : "The native run did not report frames.");
      return;
    }
    setPlayUrl(response.view.url);
    setRunId(response.view.run.runId);
    setRunning(true);
    setReplayResults([]);
  };

  const stop = async () => {
    if (!project) return;
    await guestCall("saveReplay", { name: "auto" });
    const response = await call<Extract<GameEngineResponse, { kind: "stopped" }>>({ kind: "stop", projectId: project.id, ...(runId ? { runId } : {}) });
    if (!response) return;
    setProject(response.project);
    setRunning(false);
    setPlayUrl("");
    await readLog(response.run.runId);
    await refresh();
  };

  const runReplays = async () => {
    if (!project) return;
    const response = await call<Extract<GameEngineResponse, { kind: "replays" }>>({ kind: "runReplays", projectId: project.id });
    if (!response) return;
    setReplayCount(response.replays.length);
    setReplayResults(response.results);
  };

  const readLog = async (id?: string) => {
    if (!project) return;
    const response = await call<Extract<GameEngineResponse, { kind: "log" }>>({ kind: "readLog", projectId: project.id, ...(id ? { runId: id } : {}) }, true);
    if (response) setLog({ path: response.path, text: response.text });
  };

  const saveGuest = async () => {
    const result = (await guestCall("save")) as { ok?: boolean; digest?: number; bytes?: number } | null;
    setSaveNote(result?.ok ? `Saved ${result.bytes} bytes; digest ${result.digest}. Saves: ${project?.saves.length ?? 0}` : "The save was refused.");
    if (project) {
      const response = await call<Extract<GameEngineResponse, { kind: "project" }>>({ kind: "read", projectId: project.id }, true);
      if (response) setProject(response.project);
    }
  };

  const loadGuest = async () => {
    const result = (await guestCall("load")) as { ok?: boolean; frame?: number; score?: number } | null;
    setSaveNote(result?.ok ? `Loaded frame ${result.frame} with score ${result.score}.` : "No save on this target's media yet.");
  };

  const powerCycle = async () => {
    await guestCall("save");
    setGuest(null);
    setFrameNonce((value) => value + 1);
    setSaveNote("Power-off: saved, then reloaded. Waiting for the game to restore its save.");
  };

  const toggleCrt = async (value: boolean) => {
    setCrt(value);
    await guestCall("setCrt", { value });
  };

  const toggleMods = async (value: boolean) => {
    if (!project) return;
    setModsEnabled(value);
    const response = await call<Extract<GameEngineResponse, { kind: "project" }>>({ kind: "setMods", projectId: project.id, enabled: value });
    if (response) setProject(response.project);
    if (running && playUrl) {
      const next = new URL(playUrl);
      next.searchParams.set("mods", value ? "1" : "0");
      setPlayUrl(next.toString());
    }
  };

  const exportSite = async () => {
    if (!project) return;
    const response = await call<Extract<GameEngineResponse, { kind: "export" }>>({ kind: "export", projectId: project.id });
    if (response) setExportNote(`${response.files} files -> ${response.path}`);
  };

  const generateAssets = async (source: "procedural-local" | "engine-image-model" = "procedural-local") => {
    if (!project) return;
    setAssetsNote(source === "engine-image-model" ? "Painting original art with the local image model..." : "Generating original art within the target's limits...");
    const response = await call<Extract<GameEngineResponse, { kind: "assets" }>>({ kind: "generateAssets", projectId: project.id, source });
    if (!response) return;
    const manifest = response.manifest;
    setAssetsNote(manifest ? `${manifest.source === "engine-image-model" ? "Local image model" : "Local procedural model"}: ${manifest.atlas.entries.length} sprites/tiles, ${manifest.palette.length} colours, ${manifest.tileSize}px tiles. Passes the hardware checker.` : "No asset manifest was written.");
  };

  const openEditor = async () => {
    if (!project) return;
    const response = await call<Extract<GameEngineResponse, { kind: "editor" }>>({ kind: "editor", projectId: project.id });
    if (response) setEditor(response.view);
  };

  const closeEditor = async () => {
    setEditor(null);
    if (project) await call({ kind: "closeEditor", projectId: project.id }, true);
  };

  const runPlaytest = async () => {
    if (!project || !running) {
      setPlaytestNote("Play the game first; the agent plays through the same input path.");
      return;
    }
    setPlaytest(null);
    setPlaytestNote("The agent is playing, looking for softlocks and unreachable areas, and recording video...");
    const started = (await guestCall("playtest", { strategy: "search", maxFrames: 900 })) as { ok?: boolean; message?: string } | null;
    if (!started?.ok) {
      setPlaytestNote(started?.message ?? "The playtest did not start.");
      return;
    }
    for (let attempt = 0; attempt < 90; attempt += 1) {
      await sleep(1000);
      const status = (await guestCall("status")) as GuestStatus | null;
      const report = status?.agent?.report;
      if (report) {
        setPlaytest(report);
        setPlaytestNote(`Playtest ${report.id}: ${report.frames} frames, score ${report.score}/${report.gemsTotal}, cleared ${report.cleared ? `at frame ${report.framesToClear}` : "no"}, ${report.findings.length} finding(s), video ${report.video.bytes} bytes.`);
        await call({ kind: "listPlaytests", projectId: project.id }, true);
        return;
      }
    }
    setPlaytestNote("The playtest did not report before the timeout.");
  };

  const measurePerformance = async () => {
    if (!project || !running) {
      setPerfNote("Play the game first; frame times are measured while it renders.");
      return;
    }
    const sample = (await guestCall("performance")) as { renderer?: string; frames?: number; targetFps?: number; frameTimesMs?: number[]; memoryBytes?: number | null } | null;
    if (!sample || !Array.isArray(sample.frameTimesMs) || typeof sample.frames !== "number") {
      setPerfNote("The game did not return frame times.");
      return;
    }
    const response = await call<Extract<GameEngineResponse, { kind: "performance" }>>({
      kind: "savePerformance",
      projectId: project.id,
      sample: { renderer: String(sample.renderer ?? "unknown"), frames: sample.frames, targetFps: sample.targetFps ?? 60, frameTimesMs: sample.frameTimesMs, memoryBytes: sample.memoryBytes ?? null },
    });
    if (!response) return;
    const result: GamePerformanceSample = response.sample;
    setPerfNote(`${result.renderer}: ${result.frames} frames, p50 ${result.p50Ms} ms, p95 ${result.p95Ms} ms, p99 ${result.p99Ms} ms, target ${result.targetFps} fps, ${result.hardware}. Graph: ${response.graph}`);
  };

  const exportNative = async () => {
    if (!project) return;
    setNativeNote("Compiling the standalone macOS host...");
    const response = await call<Extract<GameEngineResponse, { kind: "native" }>>({ kind: "exportNative", projectId: project.id });
    if (!response) return;
    setNativeNote(`${response.signed ? "Signed" : "Unsigned"} app ${response.path} (${Math.round(response.bytes / 1024)} KiB); the exported app ran ${response.selfTest.frames} frames at ${response.selfTest.fps} fps (${response.selfTest.renderer}).`);
    if (project) {
      const refreshed = await call<Extract<GameEngineResponse, { kind: "project" }>>({ kind: "read", projectId: project.id }, true);
      if (refreshed) setProject(refreshed.project);
    }
  };

  const exportIos = async () => {
    if (!project) return;
    setIosNote("Compiling the iOS Simulator host and launching it...");
    const response = await call<Extract<GameEngineResponse, { kind: "ios" }>>({ kind: "exportIos", projectId: project.id });
    if (!response) return;
    setIosNote(`${response.signed ? "Signed" : "Unsigned"} iOS app ${response.path}; it ran ${response.selfTest.frames} frames at ${response.selfTest.fps} fps (${response.selfTest.renderer}) on the ${response.device} simulator.`);
  };

  const exportTvos = async () => {
    if (!project) return;
    setTvosNote("Compiling the tvOS Simulator host and launching it...");
    const response = await call<Extract<GameEngineResponse, { kind: "tvos" }>>({ kind: "exportTvos", projectId: project.id });
    if (!response) return;
    setTvosNote(`${response.signed ? "Signed" : "Unsigned"} tvOS app ${response.path}; it ran ${response.selfTest.frames} frames at ${response.selfTest.fps} fps (${response.selfTest.renderer}) on the ${response.device} simulator.`);
  };

  const exportAndroid = async () => {
    if (!project) return;
    setAndroidNote("Building the APK and starting the Android Emulator...");
    const response = await call<Extract<GameEngineResponse, { kind: "android" }>>({ kind: "exportAndroid", projectId: project.id });
    if (!response) return;
    setAndroidNote(`Signed APK ${response.path} (${Math.round(response.bytes / 1024)} KiB); it ran ${response.selfTest.frames} frames at ${response.selfTest.fps} fps (${response.selfTest.renderer}) on the ${response.avd} emulator at ${response.screen}.`);
  };

  const buildRelease = async () => {
    if (!project) return;
    setReleaseNote("Building the disc image, label, box art and manual...");
    const response = await call<Extract<GameEngineResponse, { kind: "release" }>>({ kind: "buildRelease", projectId: project.id });
    if (!response) return;
    const kit: GameReleaseKit = response.kit;
    setReleaseNote(`${kit.files.length} files: ${kit.discImage}, ${kit.label}, ${kit.boxArt}, ${kit.manual} (${kit.caseFormat}).`);
  };

  const buildStore = async () => {
    if (!project) return;
    setStoreNote("Collecting real gameplay screenshots and store metadata...");
    const shots = running ? ((await guestCall("screenshots")) as string[] | null) ?? [] : [];
    const response = await call<Extract<GameEngineResponse, { kind: "store" }>>({ kind: "buildStore", projectId: project.id, screenshots: shots });
    if (!response) return;
    const kit: GameStoreKit = response.kit;
    setStoreNote(`${kit.stores.map((store) => store.id).join(", ")}: ${kit.screenshots.length} screenshot(s), trailer ${kit.trailer ? "yes" : "no"}, signed ${kit.signed}. Publishing is the owner's action.`);
  };

  const portDesign = async () => {
    if (!project) return;
    setPortNote("Porting the same design to web, console-style and native Mac...");
    const response = await call<Extract<GameEngineResponse, { kind: "ports" }>>({ kind: "port", projectId: project.id, targets: ["web", "console-style", "macos-native"] });
    if (!response) return;
    setPortMatrix(response.matrix);
    setPortNote(response.built.map((entry) => `${entry.target}: ${entry.ok ? "built" : "not built"}`).join("; "));
  };

  const checkNetplay = async (transport: "simulated" | "udp" = "simulated") => {
    if (!project) return;
    setNetplayNote(transport === "udp" ? "Two clients are playing over real network sockets with simulated latency and packet loss..." : "Simulating two peers with latency and packet loss...");
    const response = await call<Extract<GameEngineResponse, { kind: "netplay" }>>({ kind: "netplay", projectId: project.id, frames: 900, latencyFrames: 4, lossPercent: 5, transport });
    if (!response) return;
    setNetplay(response.report);
    setNetplayNote(`${response.report.rollbacks} rollback(s), ${response.report.resimulatedFrames} resimulated frames, depth ${response.report.maxRollbackDepth}, digests ${response.report.digestMatch ? "match" : "differ"} at ${response.report.latencyFrames} frames latency / ${response.report.lossPercent}% loss.`);
  };

  const applyAccessibility = async (patch: Partial<GameAccessibility>) => {
    const next: GameAccessibility = { ...accessibilityRef.current, ...patch };
    accessibilityRef.current = next;
    setAccessibility(next);
    if (project) await call({ kind: "setAccessibility", projectId: project.id, accessibility: next }, true);
    if (running) await guestCall("setAccessibility", next);
  };

  const openEngineEditor = async () => {
    if (!project || !engineDir.trim()) return;
    const response = await call<Extract<GameEngineResponse, { kind: "engineEditor" }>>({ kind: "engineEditor", projectId: project.id, dir: engineDir.trim() });
    if (response) setEngineEditor(response.view);
  };

  const closeEngineEditorBar = async () => {
    setEngineEditor(null);
    if (project) await call({ kind: "closeEngineEditor", projectId: project.id }, true);
  };

  const captureDebugger = async () => {
    if (!project || !debuggerSource.trim()) return;
    const response = await call<Extract<GameEngineResponse, { kind: "debugger" }>>({ kind: "debugger", projectId: project.id, source: debuggerSource.trim(), frames: 120 });
    if (response) setDebuggerView(response.view);
  };

  const toggleCoop = async (value: boolean) => {
    setCoop(value);
    if (project) await call({ kind: "setLocalCoop", projectId: project.id, enabled: value }, true);
    if (running) await guestCall("setCoop", { value });
  };

  const selectedTarget = GAME_TARGETS.find((entry) => entry.id === target);
  const toolchain = toolchains.find((entry) => entry.id === target);
  if (!available) return null;

  return (
    <div className="border-b border-border px-2 py-1.5 text-ui-sm" data-testid="game-engine-bar">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-medium text-foreground">Game engine</span>
        <input aria-label="Game name" data-testid="game-engine-name" className={fieldClass} value={name} onChange={(event) => setName(event.target.value)} />
        <Select value={toSelectValue(target)} onValueChange={(value) => void selectTarget(fromSelectValue(value))}>
          <SelectTrigger aria-label="Game target" data-testid="game-engine-new-target" className="justify-between">
            <SelectValue placeholder="Select a game target" />
          </SelectTrigger>
          <SelectContent>
            {GAME_TARGETS.map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>{entry.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => void create()} data-testid="game-engine-new">New game</Button>
        <Select value={toSelectValue(projectId)} onValueChange={(value) => setProjectId(fromSelectValue(value))}>
          <SelectTrigger aria-label="Game project" data-testid="game-engine-project" className="justify-between">
            <SelectValue placeholder="Choose a game project" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={toSelectValue("")}>Choose a game project</SelectItem>
            {projects.map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>{entry.name} ({entry.target})</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={toSelectValue(profile)} onValueChange={(value) => void selectTarget(target, fromSelectValue(value))} disabled={!project}>
          <SelectTrigger aria-label="Hardware profile" data-testid="game-engine-profile" className="justify-between">
            <SelectValue placeholder="Select a hardware profile" />
          </SelectTrigger>
          <SelectContent>
            {GAME_HARDWARE_PROFILES.map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>{entry.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button size="xs" variant="outline" disabled={!project || busy} onClick={() => void check()} data-testid="game-engine-check">Check limits</Button>
        <Select value={toSelectValue(renderer)} onValueChange={(value) => setRenderer(fromSelectValue(value) as "auto" | "webgpu" | "webgl2")}>
          <SelectTrigger aria-label="Renderer" data-testid="game-engine-renderer" className="justify-between">
            <SelectValue placeholder="Select a renderer" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="auto">Renderer auto</SelectItem>
            <SelectItem value="webgpu">WebGPU</SelectItem>
            <SelectItem value="webgl2">WebGL2 fallback</SelectItem>
          </SelectContent>
        </Select>
        <Button size="xs" variant="outline" disabled={!project || busy || running} onClick={() => void buildGame()} data-testid="game-engine-build">Build</Button>
        {running ? <Button size="xs" variant="outline" onClick={() => void stop()} data-testid="game-engine-stop">Stop</Button> : <Button size="xs" variant="outline" disabled={!project || busy} onClick={() => void play()} data-testid="game-engine-play">Play</Button>}
        <Button size="xs" variant="ghost" disabled={!project || busy} onClick={() => void runReplays()} data-testid="game-engine-run-replays">Run replays</Button>
        <Button size="xs" variant="ghost" disabled={!project || busy} onClick={() => void exportSite()} data-testid="game-engine-export">Export static</Button>
        <Button size="xs" variant="ghost" disabled={!project} onClick={() => void readLog()} data-testid="game-engine-read-log">Read log</Button>
        <label className="flex items-center gap-1 text-ui-xs"><input type="checkbox" data-testid="game-engine-crt" checked={crt} onChange={(event) => void toggleCrt(event.target.checked)} /> CRT</label>
        <label className="flex items-center gap-1 text-ui-xs"><input type="checkbox" data-testid="game-engine-mods" checked={modsEnabled} onChange={(event) => void toggleMods(event.target.checked)} /> Mods</label>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        <Button size="xs" variant="ghost" disabled={!project || busy} onClick={() => void generateAssets("procedural-local")} data-testid="game-engine-generate-assets">Generate art</Button>
        <Button size="xs" variant="ghost" disabled={!project || busy} onClick={() => void generateAssets("engine-image-model")} data-testid="game-engine-generate-model-assets">Generate with model</Button>
        <Button size="xs" variant="ghost" disabled={!project || busy} onClick={() => void openEditor()} data-testid="game-engine-editor">Level editor</Button>
        {running ? <Button size="xs" variant="ghost" disabled={busy} onClick={() => void runPlaytest()} data-testid="game-engine-playtest">Playtest agent</Button> : null}
        {running ? <Button size="xs" variant="ghost" disabled={busy} onClick={() => void measurePerformance()} data-testid="game-engine-perf">Measure performance</Button> : null}
        <Button size="xs" variant="ghost" disabled={!project || busy} onClick={() => void exportNative()} data-testid="game-engine-native-export">Native app</Button>
        <Button size="xs" variant="ghost" disabled={!project || busy} onClick={() => void exportIos()} data-testid="game-engine-ios-export">iOS Simulator</Button>
        <Button size="xs" variant="ghost" disabled={!project || busy} onClick={() => void exportTvos()} data-testid="game-engine-tvos-export">Apple TV Simulator</Button>
        <Button size="xs" variant="ghost" disabled={!project || busy} onClick={() => void exportAndroid()} data-testid="game-engine-android-export">Android Emulator</Button>
        <Button size="xs" variant="ghost" disabled={!project || busy} onClick={() => void buildRelease()} data-testid="game-engine-release">Physical kit</Button>
        <Button size="xs" variant="ghost" disabled={!project || busy} onClick={() => void buildStore()} data-testid="game-engine-store">Store kit</Button>
        <Button size="xs" variant="ghost" disabled={!project || busy} onClick={() => void portDesign()} data-testid="game-engine-port">Port design</Button>
        <Button size="xs" variant="ghost" disabled={!project || busy} onClick={() => void checkNetplay()} data-testid="game-engine-netplay">Netplay check</Button>
        <Button size="xs" variant="ghost" disabled={!project || busy} onClick={() => void checkNetplay("udp")} data-testid="game-engine-netplay-udp">Two-client network check</Button>
        <label className="flex items-center gap-1 text-ui-xs"><input type="checkbox" data-testid="game-engine-coop" checked={coop} onChange={(event) => void toggleCoop(event.target.checked)} /> Local co-op</label>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        <span className="text-foreground-subtle text-ui-xs">Emulator debugger</span>
        <input aria-label="Console source" data-testid="game-engine-debugger-source" className={`${fieldClass} w-48`} value={debuggerSource} onChange={(event) => setDebuggerSource(event.target.value)} placeholder="console/game.asm" />
        <Button size="xs" variant="ghost" disabled={!project || busy} onClick={() => void captureDebugger()} data-testid="game-engine-debugger">Capture views &amp; cycles</Button>
        <span className="text-foreground-subtle text-ui-xs">Native engine</span>
        <input aria-label="Native engine folder" data-testid="game-engine-native-dir" className={`${fieldClass} w-44`} value={engineDir} onChange={(event) => setEngineDir(event.target.value)} placeholder="native/ember-run" />
        <Button size="xs" variant="ghost" disabled={!project || busy} onClick={() => void openEngineEditor()} data-testid="game-engine-engine-editor">Engine level editor</Button>
        {debuggerView ? (
          <span data-testid="game-engine-debugger-summary">
            {debuggerView.platform === "gb" ? "Game Boy" : "Game Boy Advance"} · frame {debuggerView.frame} · display {debuggerView.displayOn ? "on" : "off"}, sprites {debuggerView.spritesOn ? "on" : "off"} · {debuggerView.tilesWithPixels}/{debuggerView.tilesTotal} tiles · CPU {debuggerView.cyclesPerFrame.meanLoadPercent}% of {debuggerView.cyclesPerFrame.frameBudget} cycles/frame (mean {debuggerView.cyclesPerFrame.meanActive}, worst {debuggerView.cyclesPerFrame.maxActive}, {debuggerView.cyclesPerFrame.saturatedFrames} saturated)
          </span>
        ) : null}
      </div>
      {debuggerView ? (
        <div className="mt-1 flex flex-wrap items-start gap-2" data-testid="game-engine-debugger-views">
          {([
            ["Screen", debuggerView.images.screenPngBase64],
            ["Tiles", debuggerView.images.tilesPngBase64],
            ["Background", debuggerView.images.backgroundPngBase64],
            ["Sprites", debuggerView.images.spritesPngBase64],
            ["Palettes", debuggerView.images.palettesPngBase64],
          ] as const).filter(([, png]) => png).map(([label, png]) => (
            <figure key={label} className="text-ui-xs text-foreground-subtle">
              <img alt={`${label} view`} src={`data:image/png;base64,${png}`} className="max-h-40 rounded border border-border" data-testid={`game-engine-debugger-view-${label.toLowerCase()}`} />
              <figcaption>{label}</figcaption>
            </figure>
          ))}
          <div className="min-w-48 text-ui-xs">
            <div data-testid="game-engine-debugger-registers">{Object.entries(debuggerView.registers).map(([name, value]) => `${name}=0x${value.toString(16)}`).join(" ")}</div>
            <div data-testid="game-engine-debugger-palettes">{debuggerView.palettes.map((palette) => `${palette.name} (${palette.source}): ${palette.colours.join(" ")}`).join(" | ")}</div>
            <div data-testid="game-engine-debugger-sprites">{debuggerView.sprites.length ? debuggerView.sprites.slice(0, 12).map((sprite) => `#${sprite.index} x=${sprite.x} y=${sprite.y} tile=${sprite.tile} palette=${sprite.palette} drawn=${sprite.onScreen ? "yes" : "no"} opaque=${sprite.opaquePixels}`).join(" | ") : "No sprite is drawn."}</div>
          </div>
        </div>
      ) : null}
      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-ui-xs">
        <span className="text-foreground-subtle">Accessibility</span>
        <Select value={toSelectValue(accessibility.palette)} onValueChange={(value) => void applyAccessibility({ palette: fromSelectValue(value) as GameAccessibility["palette"] })}>
          <SelectTrigger aria-label="Colour palette" data-testid="game-engine-palette" className="justify-between">
            <SelectValue placeholder="Select a colour palette" />
          </SelectTrigger>
          <SelectContent>
            {GAME_ACCESSIBILITY_PALETTES.map((entry) => <SelectItem key={entry} value={entry}>{entry}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={toSelectValue(String(accessibility.speed))} onValueChange={(value) => void applyAccessibility({ speed: Number(fromSelectValue(value)) })}>
          <SelectTrigger aria-label="Game speed" data-testid="game-engine-speed" className="justify-between">
            <SelectValue placeholder="Select a game speed" />
          </SelectTrigger>
          <SelectContent>
            {[0.5, 1, 1.5, 2].map((entry) => <SelectItem key={entry} value={String(entry)}>{entry}x</SelectItem>)}
          </SelectContent>
        </Select>
        <label className="flex items-center gap-1"><input type="checkbox" data-testid="game-engine-captions" checked={accessibility.captions} onChange={(event) => void applyAccessibility({ captions: event.target.checked })} /> Captions</label>
        {(["left", "right", "jump", "start"] as const).map((action) => (
          <label key={action} className="flex items-center gap-1">{action}
            <input aria-label={`${action} key`} data-testid={`game-engine-remap-${action}`} className={`${fieldClass} w-20`} value={accessibility.remap[action]} onChange={(event) => void applyAccessibility({ remap: { ...accessibilityRef.current.remap, [action]: event.target.value } })} />
          </label>
        ))}
      </div>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-ui-xs text-foreground-subtle">
        <span data-testid="game-engine-target-note">{selectedTarget?.detail}{toolchain && !toolchain.tools.every((tool) => tool.found) ? ` Found: ${toolchain.tools.filter((tool) => tool.found).map((tool) => tool.name).join(", ") || "none"}.` : ""}</span>
        {checked ? <span data-testid="game-engine-check-result">{checked.ok ? `Hardware check passed (${checked.profileLabel}; ${checked.checked.maxSpritesPerScanline} sprites/scanline, ${checked.checked.romBytes} ROM bytes, mapper ${checked.checked.mapper})` : checked.violations.map(violationText).join(" | ")}</span> : null}
        {build ? <span data-testid="game-engine-build-result">{build.ok ? build.message : `${build.stage}: ${build.message}`}</span> : null}
        {replayResults.length > 0 ? <span data-testid="game-engine-replay-results">{replayResults.map((result) => result.ok ? `${result.replayId}: pass (${result.frames} frames)` : `${result.replayId}: diverged at frame ${result.divergence?.frame ?? 0}`).join(" | ")}</span> : replayCount > 0 ? <span data-testid="game-engine-replay-results">{replayCount} replay(s) recorded</span> : null}
        {project ? <span data-testid="game-engine-save-state">{project.saves.length} save(s){project.saves.at(-1) ? `; last ${project.saves.at(-1)?.backend} ${project.saves.at(-1)?.bytes} bytes` : ""} {saveNote}</span> : null}
        {exportNote ? <span data-testid="game-engine-export-note">{exportNote}</span> : null}
        {assetsNote ? <span data-testid="game-engine-assets-note">{assetsNote}</span> : null}
        {playtestNote ? <span data-testid="game-engine-playtest-note">{playtestNote}</span> : null}
        {perfNote ? <span data-testid="game-engine-perf-note">{perfNote}</span> : null}
        {nativeNote ? <span data-testid="game-engine-native-note">{nativeNote}</span> : null}
        {iosNote ? <span data-testid="game-engine-ios-note">{iosNote}</span> : null}
        {tvosNote ? <span data-testid="game-engine-tvos-note">{tvosNote}</span> : null}
        {androidNote ? <span data-testid="game-engine-android-note">{androidNote}</span> : null}
        {releaseNote ? <span data-testid="game-engine-release-note">{releaseNote}</span> : null}
        {storeNote ? <span data-testid="game-engine-store-note">{storeNote}</span> : null}
        {portNote ? <span data-testid="game-engine-port-note">{portNote}</span> : null}
        {netplayNote ? <span data-testid="game-engine-netplay-note">{netplayNote}</span> : null}
        {playtest ? <span data-testid="game-engine-playtest-findings">{playtest.findings.length ? playtest.findings.map((finding) => `${finding.kind}@${finding.frame}`).join(", ") : "no defects found"}</span> : null}
        {netplay ? <span data-testid="game-engine-netplay-result">{netplay.rollbacks} rollbacks; match {String(netplay.digestMatch)}{netplay.transport === "udp" && netplay.network ? `; ${netplay.network.sent} datagrams sent, ${netplay.network.dropped} dropped` : ""}</span> : null}
        {portMatrix ? <span data-testid="game-engine-port-matrix">{portMatrix.targets.map((entry) => `${entry.target}:${entry.buildOk ? "built" : "not-built"}`).join(" | ")}</span> : null}
        {guest ? <span data-testid="game-engine-guest-status">{guest.renderer ?? "starting"} {guest.frames ?? 0} frames {guest.fps ? `${guest.fps} fps` : ""} score {guest.score ?? 0}{guest.restored ? " restored" : ""}{guest.audio ? ` audio ${guest.audio}` : ""}{guest.apu ? ` | ${guest.apu.chipLabel ?? guest.apu.chip} ${guest.apu.mode} rms ${guest.apu.rms ?? 0} samples ${guest.apu.samplesRendered ?? 0}` : ""}{guest.atlas ? ` | atlas ${guest.atlas.entries} entries` : ""}{guest.level ? ` | level ${guest.level.name} digest ${guest.level.digest}` : ""}{guest.caption ? ` | caption ${guest.caption}` : ""}</span> : null}
        {log ? <span data-testid="game-engine-log-path">{log.path}</span> : null}
      </div>
      {log ? <pre className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap rounded bg-muted p-1 text-ui-xs" data-testid="game-engine-log">{log.text.slice(-4000)}</pre> : null}
      {engineEditor ? (
        <WindowOverlay className="fixed inset-0 z-50 flex flex-col bg-black/90" data-testid="game-engine-engine-editor-overlay">
          <div className="flex items-center gap-2 border-b border-border bg-background px-2 py-1 text-ui-sm">
            <span className="font-medium">Engine level editor — {project?.name}</span>
            <span className="text-foreground-subtle" data-testid="game-engine-engine-editor-format">{engineEditor.format} · {engineEditor.levelPath} · a save passes the engine&apos;s own check.</span>
            <span className="ml-auto"><Button size="xs" variant="outline" onClick={() => void closeEngineEditorBar()} data-testid="game-engine-engine-editor-close">Close</Button></span>
          </div>
          <iframe title="Engine level editor" src={engineEditor.url} className="min-h-0 flex-1 border-0 bg-background" data-testid="game-engine-engine-editor-frame" />
        </WindowOverlay>
      ) : null}
      {editor ? (
        <WindowOverlay className="fixed inset-0 z-50 flex flex-col bg-black/90" data-testid="game-engine-editor-overlay">
          <div className="flex items-center gap-2 border-b border-border bg-background px-2 py-1 text-ui-sm">
            <span className="font-medium">Level editor — {project?.name}</span>
            <span className="text-foreground-subtle">Save a level, then Build and Play to load it.</span>
            <span className="ml-auto"><Button size="xs" variant="outline" onClick={() => void closeEditor()} data-testid="game-engine-editor-close">Close</Button></span>
          </div>
          <iframe title="Level editor" src={editor.url} className="min-h-0 flex-1 border-0 bg-background" data-testid="game-engine-editor-frame" />
        </WindowOverlay>
      ) : null}
      {running && playUrl ? (
        <WindowOverlay className="fixed inset-0 z-50 flex flex-col bg-black/90" data-testid="game-engine-play-overlay">
          <div className="flex items-center gap-2 border-b border-border bg-background px-2 py-1 text-ui-sm">
            <span className="font-medium">Playing {project?.name} ({target})</span>
            {guest ? <span className="text-foreground-subtle" data-testid="game-engine-play-status">{guest.renderer} · {guest.frames} frames · {guest.fps ?? 0} fps · score {guest.score ?? 0}{guest.restored ? " · restored" : ""}</span> : null}
            <span className="ml-auto flex items-center gap-1">
              <label className="flex items-center gap-1 text-ui-xs"><input type="checkbox" data-testid="game-engine-crt-overlay" checked={crt} onChange={(event) => void toggleCrt(event.target.checked)} /> CRT</label>
              <label className="flex items-center gap-1 text-ui-xs"><input type="checkbox" data-testid="game-engine-mods-overlay" checked={modsEnabled} onChange={(event) => void toggleMods(event.target.checked)} /> Mods</label>
              <label className="flex items-center gap-1 text-ui-xs"><input type="checkbox" data-testid="game-engine-coop-overlay" checked={coop} onChange={(event) => void toggleCoop(event.target.checked)} /> Co-op</label>
              <Select value={toSelectValue(accessibility.palette)} onValueChange={(value) => void applyAccessibility({ palette: fromSelectValue(value) as GameAccessibility["palette"] })}>
                <SelectTrigger aria-label="Colour palette while playing" data-testid="game-engine-palette-overlay" className="justify-between">
                  <SelectValue placeholder="Select a colour palette" />
                </SelectTrigger>
                <SelectContent>
                  {GAME_ACCESSIBILITY_PALETTES.map((entry) => <SelectItem key={entry} value={entry}>{entry}</SelectItem>)}
                </SelectContent>
              </Select>
              <Select value={toSelectValue(String(accessibility.speed))} onValueChange={(value) => void applyAccessibility({ speed: Number(fromSelectValue(value)) })}>
                <SelectTrigger aria-label="Game speed while playing" data-testid="game-engine-speed-overlay" className="justify-between">
                  <SelectValue placeholder="Select a game speed" />
                </SelectTrigger>
                <SelectContent>
                  {[0.5, 1, 1.5, 2].map((entry) => <SelectItem key={entry} value={String(entry)}>{entry}x</SelectItem>)}
                </SelectContent>
              </Select>
              <label className="flex items-center gap-1 text-ui-xs"><input type="checkbox" data-testid="game-engine-captions-overlay" checked={accessibility.captions} onChange={(event) => void applyAccessibility({ captions: event.target.checked })} /> Captions</label>
              <label className="flex items-center gap-1 text-ui-xs">jump key
                <input aria-label="Jump key while playing" data-testid="game-engine-remap-jump-overlay" className={`${fieldClass} w-16`} value={accessibility.remap.jump} onChange={(event) => void applyAccessibility({ remap: { ...accessibilityRef.current.remap, jump: event.target.value } })} />
              </label>
              <Button size="xs" variant="outline" onClick={() => void saveGuest()} data-testid="game-engine-save">Save</Button>
              <Button size="xs" variant="outline" onClick={() => void loadGuest()} data-testid="game-engine-load">Load</Button>
              <Button size="xs" variant="outline" onClick={() => void powerCycle()} data-testid="game-engine-power-cycle">Power cycle</Button>
              <Button size="xs" variant="outline" onClick={() => void guestCall("enableAudio").then(() => setSaveNote("Audio requested; click the game once."))} data-testid="game-engine-sound">Sound</Button>
              <Button size="xs" variant="outline" onClick={() => void guestCall("saveReplay", { name: "manual" }).then(() => setSaveNote("Replay saved."))} data-testid="game-engine-save-replay">Save replay</Button>
              <Button size="xs" variant="outline" onClick={() => void runPlaytest()} data-testid="game-engine-playtest-overlay">Playtest</Button>
              <Button size="xs" variant="outline" onClick={() => void measurePerformance()} data-testid="game-engine-perf-overlay">Measure</Button>
              <Button size="xs" variant="outline" onClick={() => void readLog()} data-testid="game-engine-read-log-overlay">Log</Button>
              <Button size="xs" variant="outline" onClick={() => void guestCall("crash")} data-testid="game-engine-crash">Crash</Button>
              <Button size="xs" variant="outline" onClick={() => void guestCall("input", { action: "right", pressed: true })} data-testid="game-engine-right">Right</Button>
              <Button size="xs" variant="outline" onClick={() => void guestCall("input", { action: "right", pressed: false })} data-testid="game-engine-still">Still</Button>
              <Button size="xs" variant="destructive" onClick={() => void stop()} data-testid="game-engine-stop-overlay">Stop</Button>
            </span>
          </div>
          <iframe
            ref={frameRef}
            title="Game preview"
            src={`${playUrl}${frameNonce ? `&cycle=${frameNonce}` : ""}`}
            allow="webgpu; gamepad; autoplay"
            className="min-h-0 flex-1 border-0 bg-black"
            style={{ flex: 1, minHeight: 0 }}
            tabIndex={0}
            onLoad={() => frameRef.current?.focus()}
            onClick={() => frameRef.current?.focus()}
            data-testid="game-engine-frame"
          />
          {saveNote ? <div className="bg-background px-2 py-1 text-ui-xs" data-testid="game-engine-save-note">{saveNote}</div> : null}
          {log ? <pre className="max-h-28 overflow-auto whitespace-pre-wrap bg-background px-2 py-1 text-ui-xs" data-testid="game-engine-overlay-log">{log.text.slice(-4000)}</pre> : null}
        </WindowOverlay>
      ) : null}
    </div>
  );
}
