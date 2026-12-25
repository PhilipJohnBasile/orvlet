import { app, BrowserWindow, webContents as electronWebContents } from "electron";
import type { UtilityProcess as ElectronUtilityProcess } from "electron";
import os from "node:os";
import { join } from "node:path";
import {
  formatOrvletAgentProcessName,
  formatOrvletGpuProcessName,
  formatOrvletHostProcessName,
  formatOrvletMainProcessName,
  formatOrvletRendererProcessName,
  formatOrvletUtilityProcessName,
  type HostResourceUsageProcess,
  type ResourceUsageProcess,
  type ResourceUsageSnapshot,
  type OrvletProvider,
} from "@orvlet/shared";
import { logger } from "./logger.js";
import { normalizeElectronCpuToMachinePercent } from "./electronCpuNormalization.js";
import { buildAuxiliaryRendererName } from "./resourceManagerProcessNames.js";
import { restrictAppWindowNavigation } from "./desktopWindowChrome.js";
import { sampleResourceManagerGpuMemory } from "./resourceManagerGpuMemory.js";
import {
  applyEngineFootprint,
  forgetHostResourceUsage,
  requestHostResourceUsage,
} from "./resourceManagerHostSampling.js";

/**
 * The resource manager.
 *
 * main only does three things: per-process Electron project metrics (app.getAppMetrics), system-wide metrics (os),
 * and fusing host external processes. All external processes are completed inside the host —
 * Historical bug: main's synchronous/outward ps and PowerShell calls would stall the whole app.
 */

const preloadPath = join(import.meta.dirname, "../preload/resourceManager.cjs");
const RESOURCE_MANAGER_WINDOW_TITLE = "Resource Manager";
const BROWSER_USE_PLUGIN_NAME = "browser-use";

/** System machine CPU: the busy/total difference between two os.cpus() calls */
interface SystemCpuMeter {
  read(): number;
}

function createSystemCpuMeter(
  readCpus: () => Array<{ times: Record<string, number> }> = () => os.cpus(),
): SystemCpuMeter {
  let previous: { busy: number; total: number } | null = null;
  return {
    read() {
      let busy = 0;
      let total = 0;
      for (const cpu of readCpus()) {
        for (const [key, value] of Object.entries(cpu.times)) {
          total += value;
          if (key !== "idle") busy += value;
        }
      }
      const current = { busy, total };
      const baseline = previous;
      previous = current;
      if (!baseline || current.total <= baseline.total) return 0;
      const percent = ((current.busy - baseline.busy) / (current.total - baseline.total)) * 100;
      return Math.max(0, Math.min(100, Math.round(percent * 10) / 10));
    },
  };
}

// Example: Only one Resource Manager window is allowed at the same time
let instance: BrowserWindow | null = null;
let samplingController: AbortController | undefined;

function stopResourceUsageSampling(): void {
  samplingController?.abort();
  samplingController = undefined;
  for (const label of hostProcesses.keys()) forgetHostResourceUsage(label);
}

/** Only the resource manager can open the observation; Main It has a unique life cycle. */
export function setResourceUsageSamplingActive(senderId: number, active: boolean): void {
  if (!instance || instance.isDestroyed() || instance.webContents.id !== senderId) return;
  if (active) samplingController ??= new AbortController();
  else stopResourceUsageSampling();
}

export async function getResourceUsageSnapshot(senderId: number): Promise<ResourceUsageSnapshot> {
  if (
    !instance ||
    instance.isDestroyed() ||
    instance.webContents.id !== senderId ||
    !samplingController
  ) {
    throw new Error("Resource sampling is inactive");
  }
  const signal = samplingController.signal;
  const result = await buildResourceUsageSnapshot({ signal });
  signal.throwIfAborted();
  return result;
}

export function getResourceManagerWindowId(): number | null {
  if (!instance || instance.isDestroyed()) {
    return null;
  }
  return instance.id;
}

/**
 * recording active host process (utility process).
 * each of BrowserWindow Register only one window-scoped Host; Remote connection is no longer independent Host PID.
 * key = window label (as "local-2"), value = UtilityProcess
 */
const hostProcesses = new Map<string, ElectronUtilityProcess>();

interface RegisteredAgentProcess {
  pid: number;
  provider: OrvletProvider;
  workspacePath: string;
  command: string;
  args: string[];
  startedAt: number;
}

const hostAgentProcesses = new Map<string, Map<number, RegisteredAgentProcess>>();

export function registerHostProcess(label: string, child: ElectronUtilityProcess): void {
  hostProcesses.set(label, child);
}

export function unregisterHostProcess(label: string): void {
  hostProcesses.delete(label);
  hostAgentProcesses.delete(label);
  forgetHostResourceUsage(label);
}

export function registerHostAgentProcess(label: string, process: RegisteredAgentProcess): void {
  let processes = hostAgentProcesses.get(label);
  if (!processes) {
    processes = new Map();
    hostAgentProcesses.set(label, processes);
  }

  processes.set(process.pid, process);
}

export function unregisterHostAgentProcess(label: string, pid: number): void {
  const processes = hostAgentProcesses.get(label);
  if (!processes) {
    return;
  }

  processes.delete(pid);
  if (processes.size === 0) {
    hostAgentProcesses.delete(label);
  }
}

/** browser-use The browser guest is main in WebContentsView, The renderer to the integrated plugins browser-use */
let browserUseGuestWebContentsIdsProvider: () => Iterable<number> = () => [];

/** The running Orvlet Engine's pid and last reported footprint (specs/orvlet-engine.md, Resource Manager). */
let engineProcessProvider: () => { pid: number; footprintBytes?: number } | undefined = () => undefined;

export function setEngineProcessProvider(provider: () => { pid: number; footprintBytes?: number } | undefined): void {
  engineProcessProvider = provider;
}

export function setBrowserUseGuestWebContentsIdsProvider(provider: () => Iterable<number>): void {
  browserUseGuestWebContentsIdsProvider = provider;
}

// ---------------------------------------------------------------------------
// window
// ---------------------------------------------------------------------------

/**
 * Open the Resource Manager window (single example).
 * If there are already instances, focus, not repeat creation.
 */
export function openResourceManager(): void {
  if (instance && !instance.isDestroyed()) {
    instance.focus();
    return;
  }

  instance = new BrowserWindow({
    width: 900,
    height: 600,
    minWidth: 640,
    minHeight: 420,
    title: RESOURCE_MANAGER_WINDOW_TITLE,
    // Do not inherit the custom title bar in the main window, use the system default title bar
    backgroundColor: "#1e1e1e",
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });
  restrictAppWindowNavigation(instance.webContents, logger);

  // Stay consistent with the main window: the production package always carries the rendering resources in the signature package.
  if (!app.isPackaged && process.env["ELECTRON_RENDERER_URL"]) {
    const base = process.env["ELECTRON_RENDERER_URL"];
    instance.loadURL(`${base}/resource-manager.html`);
  } else {
    instance.loadFile(join(import.meta.dirname, "../renderer/resource-manager.html"));
  }

  instance.on("closed", () => {
    stopResourceUsageSampling();
    instance = null;
  });
  instance.webContents.on("render-process-gone", stopResourceUsageSampling);
  instance.webContents.on("destroyed", stopResourceUsageSampling);

  logger.info("[resource-manager] window opened");
}

// ---------------------------------------------------------------------------
// Imagine quickly
// ---------------------------------------------------------------------------

function baseProcess(
  pid: number,
  name: string,
  groupKey: string,
  cpuPercent: number,
  memoryBytes: number,
): ResourceUsageProcess {
  return {
    pid,
    name,
    category: "base",
    groupKey,
    groupLabel: groupKey,
    cpuPercent,
    memoryBytes,
    sampled: true,
  };
}

/** Electron The process ( main / gpu / renderer / host / utility)→ The process */
function collectElectronProcesses(): ResourceUsageProcess[] {
  const metrics = app.getAppMetrics();
  const metricsByPid = new Map(metrics.map((m) => [m.pid, m]));
  const assigned = new Set<number>();
  const rows: ResourceUsageProcess[] = [];
  const metricsOf = (pid: number): { cpuPercent: number; memoryBytes: number } => {
    const metric = metricsByPid.get(pid);
    return {
      cpuPercent: normalizeElectronCpuToMachinePercent(metric?.cpu.percentCPUUsage),
      // getAppMetrics of workingSetSize The unit is KB
      memoryBytes: (metric?.memory.workingSetSize ?? 0) * 1024,
    };
  };
  const push = (row: ResourceUsageProcess): void => {
    if (assigned.has(row.pid)) return;
    assigned.add(row.pid);
    rows.push(row);
  };

  const mainMetrics = metricsOf(process.pid);
  push(
    baseProcess(
      process.pid,
      formatOrvletMainProcessName(),
      "main",
      mainMetrics.cpuPercent,
      mainMetrics.memoryBytes,
    ),
  );

  for (const m of metrics) {
    if (m.type === "GPU") {
      const { cpuPercent, memoryBytes } = metricsOf(m.pid);
      push(baseProcess(m.pid, formatOrvletGpuProcessName(), "gpu", cpuPercent, memoryBytes));
    }
  }

  // The same OS The process may carry several BrowserWindow, by PID Go to Weight.
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    const rendererPid = win.webContents.getOSProcessId();
    if (rendererPid <= 0) continue;
    const { cpuPercent, memoryBytes } = metricsOf(rendererPid);
    push(
      baseProcess(
        rendererPid,
        formatOrvletRendererProcessName(win.getTitle() || `Window ${win.id}`),
        "renderer",
        cpuPercent,
        memoryBytes,
      ),
    );
  }

  // browser-use The browser guest: renderer Process but to the built-in plugins.
  const browserUseGuestIds = new Set(browserUseGuestWebContentsIdsProvider());
  for (const contents of electronWebContents.getAllWebContents()) {
    if (contents.isDestroyed()) continue;
    const rendererPid = contents.getOSProcessId();
    if (rendererPid <= 0 || assigned.has(rendererPid)) continue;
    const { cpuPercent, memoryBytes } = metricsOf(rendererPid);
    const name = buildAuxiliaryRendererName(contents);
    if (browserUseGuestIds.has(contents.id)) {
      push({
        pid: rendererPid,
        name,
        category: "builtin-plugin",
        groupKey: `builtin:${BROWSER_USE_PLUGIN_NAME}`,
        groupLabel: BROWSER_USE_PLUGIN_NAME,
        cpuPercent,
        memoryBytes,
        sampled: true,
      });
      continue;
    }
    push(baseProcess(rendererPid, name, "renderer", cpuPercent, memoryBytes));
  }

  // host is main through utilityProcess.fork() Direct subprocesses created.
  for (const [label, child] of hostProcesses) {
    if (child.pid == null) continue;
    const { cpuPercent, memoryBytes } = metricsOf(child.pid);
    push(
      baseProcess(child.pid, formatOrvletHostProcessName(label), "host", cpuPercent, memoryBytes),
    );
  }

  for (const m of metrics) {
    if (assigned.has(m.pid)) continue;
    const { cpuPercent, memoryBytes } = metricsOf(m.pid);
    push(
      baseProcess(
        m.pid,
        m.type === "Utility"
          ? formatOrvletUtilityProcessName(m.name || String(m.pid))
          : formatOrvletUtilityProcessName(m.type, "process"),
        "utility",
        cpuPercent,
        memoryBytes,
      ),
    );
  }

  return rows;
}

async function collectHostProcesses(signal?: AbortSignal): Promise<HostResourceUsageProcess[]> {
  const engine = engineProcessProvider();
  const hosts = [...hostProcesses].sort(([left], [right]) => left.localeCompare(right));
  const results = await Promise.all(
    hosts.map(([label, child], index) =>
      child.pid != null
        ? // One Host samples the engine: every Host reads the same process table.
          requestHostResourceUsage(label, child, undefined, signal, index === 0 ? engine?.pid : undefined)
        : [],
    ),
  );
  return applyEngineFootprint(results.flat(), engine);
}

/** Agent The registration bottom: Host Not rewarded yet Agent Also appeared in the list (indicator not taken) */
function collectUnsampledAgentProcesses(sampledPids: Set<number>): ResourceUsageProcess[] {
  const rows: ResourceUsageProcess[] = [];
  for (const processes of hostAgentProcesses.values()) {
    for (const agent of [...processes.values()].sort(
      (left, right) => left.startedAt - right.startedAt,
    )) {
      if (sampledPids.has(agent.pid)) continue;
      rows.push({
        pid: agent.pid,
        name: formatOrvletAgentProcessName(agent.provider, agent.workspacePath),
        category: "base",
        groupKey: "cli",
        groupLabel: "cli",
        cpuPercent: 0,
        memoryBytes: 0,
        sampled: false,
      });
    }
  }
  return rows;
}

const systemCpuMeter = createSystemCpuMeter();

/** A full picture: Electron process + Host External Processes + The total system */
async function buildResourceUsageSnapshot(
  options: { includeHosts?: boolean; signal?: AbortSignal } = {},
): Promise<ResourceUsageSnapshot> {
  const electronProcesses = collectElectronProcesses();
  const memoryTotalBytes = os.totalmem();
  const [hostRows, gpuMemory] = await Promise.all([
    options.includeHosts === false ? Promise.resolve([]) : collectHostProcesses(options.signal),
    sampleResourceManagerGpuMemory(memoryTotalBytes, { signal: options.signal }),
  ]);

  const electronPids = new Set(electronProcesses.map((row) => row.pid));
  const processes: ResourceUsageProcess[] = [...electronProcesses];
  for (const row of hostRows) {
    // Host I will see the tree again Host Outside of yourself Electron The process? no (they are all main the child’s process,
    // but pid In extreme circumstances, recurrence is still Electron The indicators are priority.
    if (electronPids.has(row.pid)) continue;
    processes.push({ ...row, sampled: true });
  }
  processes.push(...collectUnsampledAgentProcesses(new Set(processes.map((row) => row.pid))));

  const appTotals = processes.reduce(
    (total, row) => ({
      cpuPercent: total.cpuPercent + row.cpuPercent,
      memoryBytes: total.memoryBytes + row.memoryBytes,
    }),
    { cpuPercent: 0, memoryBytes: 0 },
  );
  return {
    sampledAt: Date.now(),
    logicalCpuCount: os.cpus().length,
    system: {
      cpuPercent: systemCpuMeter.read(),
      memoryTotalBytes,
      memoryUsedBytes: Math.max(0, memoryTotalBytes - os.freemem()),
    },
    app: {
      cpuPercent: Math.round(appTotals.cpuPercent * 10) / 10,
      memoryBytes: appTotals.memoryBytes,
    },
    processes,
    gpuMemory,
  };
}
