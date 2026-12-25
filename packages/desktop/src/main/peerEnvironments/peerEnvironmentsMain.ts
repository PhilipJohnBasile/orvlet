// Electron glue for saved peer environments (specs/peer-environments.md): Settings calls, the state
// broadcast, resume and focus re-checks, and the OS-backed encryption of device tokens. Every channel
// is behind the IPC sender gate (only the Orvlet interface's main frame reaches it). With no saved
// environment nothing connects and no credential is read.
import { createLocalUsageReader } from "./localUsageReader.js";
import { execFile } from "node:child_process";
import { cpus, hostname, loadavg, networkInterfaces } from "node:os";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { app, BrowserWindow, ipcMain, powerMonitor, safeStorage } from "electron";
import {
  closePeerPortForwardRequestSchema,
  mapPeerPreviewUrlRequestSchema,
  openPeerPortForwardRequestSchema,
  PlatformChannels,
} from "@orvlet/shared";
import { createDesktopCredentialEncryption } from "../desktopCredentialEncryption.js";
import { resolveDesktopSettingsFilePath } from "../desktopSettingsPath.js";
import type { PeerResourceReport } from "@orvlet/shared/peer-environments";
import { LoopbackTunnelManager } from "./loopbackTunnelManager.js";
import { PeerEnvironmentService } from "./peerEnvironmentService.js";
import { createGhSourceControl, type GhRunner } from "./peerSourceControl.js";
import { PeerEnvironmentStore } from "./peerEnvironmentStore.js";
import { createPeerPhoneHosts, type PeerPhoneHosts } from "./peerPhoneHosts.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

const runGh: GhRunner = (args, options) =>
  new Promise((resolve) => {
    const child = execFile("gh", args, { timeout: options.timeoutMs, maxBuffer: 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: "1" } }, (error, stdout, stderr) => {
      const code = (error as NodeJS.ErrnoException & { killed?: boolean }) ?? null;
      resolve({
        exitCode: error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : null) : 0,
        stdout: String(stdout),
        stderr: String(stderr),
        timedOut: Boolean(code?.killed),
      });
    });
    if (options.stdin !== undefined) child.stdin?.end(options.stdin);
  });

/** CPU and memory use of this Mac as fractions; null when they cannot be measured. */
export function measureLocalResources(): PeerResourceReport {
  const info = process.getSystemMemoryInfo();
  const count = cpus().length;
  const memoryUsed = info.total > 0 ? Math.min(1, Math.max(0, 1 - info.free / info.total)) : null;
  const cpuLoad = count > 0 ? Math.min(1, Math.max(0, loadavg()[0]! / count)) : null;
  return { name: hostname().split(".")[0] ?? "This Mac", cpuLoad, memoryUsed };
}

/** Project names open on this Mac, read from the saved window session and recent projects (names only, no paths). */
async function readLocalProjectNames(): Promise<string[]> {
  try {
    const raw = JSON.parse(await readFile(resolveDesktopSettingsFilePath(), "utf8")) as { recentProjects?: unknown; lastWorkspaceSession?: unknown };
    const paths = new Set<string>();
    for (const entry of Array.isArray(raw.recentProjects) ? raw.recentProjects : []) if (typeof entry === "string") paths.add(entry);
    for (const entry of Array.isArray(raw.lastWorkspaceSession) ? raw.lastWorkspaceSession : []) {
      const record = entry as { kind?: unknown; workspacePath?: unknown; workspacePurpose?: unknown };
      if (record.kind === "local" && record.workspacePurpose !== "conversation" && typeof record.workspacePath === "string") paths.add(record.workspacePath);
    }
    return [...paths].map((path) => basename(path)).filter((name) => name.length > 0);
  } catch {
    return [];
  }
}

export function installPeerEnvironments(options: {
  logger: Logger;
  listMainWindows: () => BrowserWindow[];
}): {
  shutdown(): Promise<void>;
  service: PeerEnvironmentService;
  loopbackTunnel: LoopbackTunnelManager;
  /** Host endpoints a linked environment may call; handed to the remote-control listener. */
  hostHooks(): NonNullable<import("../remoteControl/remoteControlController.js").RemoteControlControllerDeps["peer"]>;
  /** Connected environments a paired phone may cycle to; handed to the remote-control listener. */
  phoneHosts(): PeerPhoneHosts;
} {
  const { logger } = options;
  const encryption = createDesktopCredentialEncryption({ whenReady: () => app.whenReady(), safeStorage });
  const store = new PeerEnvironmentStore(join(dirname(resolveDesktopSettingsFilePath()), "peer-environments.json"), encryption);
  const localUsage = createLocalUsageReader();
  let loopbackTunnel!: LoopbackTunnelManager;
  const service = new PeerEnvironmentService({
    store,
    logger,
    now: Date.now,
    machineName: () => hostname().split(".")[0] ?? "this Mac",
    interfaces: () => networkInterfaces() as Record<string, Array<{ address: string; internal?: boolean }>>,
    delegationsPath: join(dirname(resolveDesktopSettingsFilePath()), "peer-delegations.json"),
    localResources: measureLocalResources,
    localProjectNames: readLocalProjectNames,
    localUsage,
    onEnvironmentRemoved: (environmentId) => {
      void loopbackTunnel?.closeEnvironment(environmentId).catch((error: unknown) =>
        logger.warn("[loopback-tunnel] failed closing forwards for removed environment", error),
      );
    },
    onChanged: (state) => {
      for (const window of options.listMainWindows()) {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send(PlatformChannels.PeerEnvironmentsStateChanged, state);
        }
      }
    },
  });
  loopbackTunnel = new LoopbackTunnelManager({
    resolveTarget: (environmentId) => service.resolveActiveRouteTarget(environmentId),
    logger,
    now: Date.now,
    onForwardsChanged: (forwards) => {
      for (const window of options.listMainWindows()) {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send(PlatformChannels.PeerPortForwardsChanged, forwards);
        }
      }
    },
  });
  const ready = service
    .initialize()
    .then(() => service.start())
    .catch((error: unknown) => logger.warn("[peer-environments] could not start", error));

  ipcMain.handle(PlatformChannels.PeerEnvironmentsGetState, async () => {
    await ready;
    return service.getState();
  });
  ipcMain.handle(PlatformChannels.PeerEnvironmentsQuery, async (_event, query: unknown) => {
    await ready;
    return service.query(query);
  });
  ipcMain.handle(PlatformChannels.PeerEnvironmentsAct, async (_event, action: unknown) => {
    await ready;
    return service.act(action);
  });
  ipcMain.handle(PlatformChannels.PeerListRemoteThreadsReadOnly, async (_event, environmentId: unknown) => {
    await ready;
    if (typeof environmentId !== "string" || environmentId.trim() === "" || environmentId.length > 64) {
      throw new Error("Choose an environment to inspect.");
    }
    return service.listRemoteThreadsReadOnly(environmentId);
  });
  ipcMain.handle(PlatformChannels.PeerBrokerTransitivePairing, async (_event, request: unknown) => {
    await ready;
    return service.brokerTransitivePairing(request);
  });
  ipcMain.handle(PlatformChannels.PeerPortForwardsList, async () => {
    await ready;
    return loopbackTunnel.listForwards();
  });
  ipcMain.handle(PlatformChannels.PeerPortForwardOpen, async (_event, raw: unknown) => {
    await ready;
    const parsed = openPeerPortForwardRequestSchema.safeParse(raw);
    if (!parsed.success) throw new Error("Choose an environment and a remote port from 1 to 65535.");
    return loopbackTunnel.openForward(parsed.data);
  });
  ipcMain.handle(PlatformChannels.PeerPortForwardClose, async (_event, raw: unknown) => {
    await ready;
    const parsed = closePeerPortForwardRequestSchema.safeParse(raw);
    if (!parsed.success) throw new Error("Choose an environment and a remote port to stop forwarding.");
    await loopbackTunnel.closeForward(parsed.data);
  });
  ipcMain.handle(PlatformChannels.PeerPreviewUrlMap, async (_event, raw: unknown) => {
    await ready;
    const parsed = mapPeerPreviewUrlRequestSchema.safeParse(raw);
    if (!parsed.success) throw new Error("Choose an environment and a loopback preview URL.");
    return loopbackTunnel.mapPreviewUrl(parsed.data);
  });

  const onSuspend = () => service.setSuspended(true);
  const onResume = () => {
    service.setSuspended(false);
    void service.noteResume();
  };
  powerMonitor.on("suspend", onSuspend);
  powerMonitor.on("resume", onResume);
  app.on("browser-window-focus", onResume);

  const sourceControl = createGhSourceControl({ run: runGh, now: Date.now, level: () => service.getState().sharesSourceControl });
  return {
    service,
    loopbackTunnel,
    phoneHosts: () => createPeerPhoneHosts(service),
    hostHooks: () => ({
      resources: measureLocalResources,
      // A linked machine with diagnostics:read gets this Mac's own provider-history totals, never an estimate.
      usage: () => localUsage(),
      outgoingLinks: () => service.outgoingLinkSummaries(),
      sourceControl,
    }),
    shutdown: async () => {
      await loopbackTunnel.shutdown();
      service.stop();
      powerMonitor.removeListener("suspend", onSuspend);
      powerMonitor.removeListener("resume", onResume);
      app.removeListener("browser-window-focus", onResume);
    },
  };
}
