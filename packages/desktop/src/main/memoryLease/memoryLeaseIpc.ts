import { withEngineBrokerNotifications } from "./engineBrokerNotifier.js";
// Main wiring of the unified-memory lease broker (specs/unified-memory-lease-broker.md): its
// state folder under Orvlet's local data, the Orvlet Engine adapter, the renderer IPC (every
// payload validated by the broker) and the status broadcast to every window.
import { join } from "node:path";
import { BrowserWindow, ipcMain } from "electron";
import { ZodError } from "zod";
import { PlatformChannels } from "@orvlet/shared";
import type { MemoryLeaseStatus } from "@orvlet/shared/memory-lease-broker";
import { createMemoryLeaseBroker, type MemoryLeaseBroker } from "./memoryLeaseBroker.js";
import { createEnrolledEngineAdapter, createOrvletEngineAdapter, type OrvletEngineLeaseSupervisor } from "./memoryLeaseEngines.js";
import { createMemoryLeaseProbe } from "./memoryLeaseProbe.js";
import { managedEngineBrokerLaunchOptions } from "../managedEngines/managedEngineLaunchAdmission.js";
import type { ManagedEngineManager } from "../managedEngines/managedEngineContract.js";
import { spawnEngine } from "./memoryLeaseSpawn.js";
import { createMemoryLeaseEventLog, createMemoryLeaseStore } from "./memoryLeaseStore.js";

export function broadcastMemoryLeaseStatus(status: MemoryLeaseStatus): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(PlatformChannels.MemoryLeaseStatusChanged, status);
  }
}


export async function installMemoryLeaseBroker(options: {
  dataRoot: string;
  managedEngines: ManagedEngineManager;
  supervisor: OrvletEngineLeaseSupervisor | null;
  logger: { warn(message: string): void };
}): Promise<MemoryLeaseBroker> {
  const directory = join(options.dataRoot, "memory-leases");
  const probe = createMemoryLeaseProbe();
  const broker = createMemoryLeaseBroker({
    store: createMemoryLeaseStore(directory),
    log: withEngineBrokerNotifications(await createMemoryLeaseEventLog(directory)),
    probe,
    ...(options.supervisor ? { orvletEngine: createOrvletEngineAdapter(options.supervisor) } : {}),
    adapterFor: (enrollment) => createEnrolledEngineAdapter(enrollment, { fetch, listeningPid: (port) => probe.listeningPid(port) }),
    onStatus: broadcastMemoryLeaseStatus,
    ...managedEngineBrokerLaunchOptions(options.managedEngines, spawnEngine),
    // Orvlet's own windows and helpers are not "unleased holders"; the engine is judged by its lease.
    ownPids: () => new Set([process.pid, ...(BrowserWindow.getAllWindows().flatMap((window) => (window.isDestroyed() ? [] : [window.webContents.getOSProcessId()])))]),
  });
  await broker.start().catch((error: unknown) => {
    options.logger.warn(`[memory-leases] the broker did not start: ${error instanceof Error ? error.message : String(error)}`);
  });
  // A rejected request reaches the window as one plain sentence, never a validation dump.
  const plain = (run: (payload: unknown) => Promise<MemoryLeaseStatus>) => async (_event: unknown, payload: unknown) => {
    try {
      return await run(payload);
    } catch (error) {
      if (error instanceof ZodError) throw new Error(error.issues[0]?.message ?? "The request was not valid.");
      throw error;
    }
  };
  ipcMain.handle(PlatformChannels.MemoryLeaseGetStatus, () => broker.status());
  ipcMain.handle(PlatformChannels.MemoryLeaseEnroll, plain(broker.enroll));
  ipcMain.handle(PlatformChannels.MemoryLeaseUpdateEnrollment, plain(broker.updateEnrollment));
  ipcMain.handle(PlatformChannels.MemoryLeaseUnenroll, plain(broker.unenroll));
  ipcMain.handle(PlatformChannels.MemoryLeaseUpdateSettings, plain(broker.updateSettings));
  ipcMain.handle(PlatformChannels.MemoryLeaseHold, plain(broker.hold));
  ipcMain.handle(PlatformChannels.MemoryLeaseRelease, plain(broker.release));
  ipcMain.handle(PlatformChannels.MemoryLeaseStartEngine, plain(broker.startEngine));
  return broker;
}
