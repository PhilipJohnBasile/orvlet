import { join } from "node:path";
import {
  getAppConfigDir,
  getTasksIndexDatabasePath,
  markTasksStoragePrepared,
  migrateRetiredIdentifierFiles,
  resolveOrvletAgentSpawnCwd,
} from "@orvlet/services/storage-startup";
import type { DatabaseStartupState } from "@orvlet/shared/database-startup";
import { DatabaseStartupCoordinator } from "./databaseStartupCoordinator.js";
import { StartupDiskSampler } from "./startupDiskSampler.js";
import {
  isStorageTurnTimeout,
  prepareHostStorage,
  prepareSessionStorage,
} from "./storagePreparationProcesses.js";

const BASELINE_BUDGET_MS = 250;
export function createHostDatabaseStartup(options: {
  startupId?: string;
  cwd: string;
  workingDirectories?: string[];
  env?: Record<string, string>;
  publish: (state: DatabaseStartupState) => void;
  initializeServices: () => Promise<void>;
  onFailure: (error: unknown) => void;
  /** Local startup timeline (specs/standalone-desktop.md, "Startup"); never sent anywhere. */
  trace?: (step: string) => void;
}) {
  const trace = options.trace ?? (() => undefined);
  const abort = new AbortController();
  let sampler: StartupDiskSampler | undefined;
  const coordinator = new DatabaseStartupCoordinator({
    startupId: options.startupId,
    publish: options.publish,
    prepare: async (report) => {
      const preparedPaths = new Set<string>();
      sampler = new StartupDiskSampler({ onSample: (disk) => coordinator.updateDisk(disk) });
      const currentSampler = sampler;
      const observePath = async (path: string) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            currentSampler.addPath(path),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, BASELINE_BUDGET_MS);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        currentSampler.sealBaseline(path);
        coordinator.updateDisk(currentSampler.snapshot());
      };
      try {
        report("preparing_host_storage", "checking");
        // Rewrite retired identifiers in stored JSON before any reader sees them. A file it cannot rewrite is
        // left as it was and logged; that never blocks startup.
        trace("prepare:start");
        await migrateRetiredIdentifierFiles();
        trace("prepare:retired-identifiers");
        const candidates = options.workingDirectories?.length
          ? options.workingDirectories
          : [options.cwd];
        const directories = new Set<string>();
        for (const candidate of candidates) {
          // A historical project ENOTDIR/unauthorized error is not a database failure; use the same cwd selection rules as the ordinary Agent.
          const { cwd } = await resolveOrvletAgentSpawnCwd({
            requestedCwd: candidate,
            workspacePath: candidate,
            spawnFallbackCwd: options.cwd,
          });
          directories.add(cwd);
        }
        // Resolve a relative sessionDbPath against the actual process cwd; do not fall back to another empty repository.
        const pendingDirectories = [...directories];
        // Session storage workers start now and load their bundle while the tasks index is prepared. Each one
        // acknowledges its storage path only after the previous step succeeded, so storage is still opened,
        // migrated and reported strictly in order.
        const sessionAbort = new AbortController();
        const forwardAbort = () => sessionAbort.abort();
        abort.signal.addEventListener("abort", forwardAbort, { once: true });
        let grantTasksTurn!: () => void;
        let denyTasksTurn!: () => void;
        const tasksTurn = new Promise<void>((resolve, reject) => {
          grantTasksTurn = resolve;
          denyTasksTurn = () => reject(new Error("Tasks index preparation did not complete"));
        });
        void tasksTurn.catch(() => undefined);
        const prepareDirectory = (cwd: string, index: number, waitForTurn?: Promise<void>) =>
          prepareSessionStorage({
            cwd,
            env: options.env,
            signal: sessionAbort.signal,
            preparedPaths,
            compileCacheDir: join(getAppConfigDir(), "cache", "storage-preparation"),
            waitForTurn,
            report: (phase, details) =>
              report("preparing_session_storage", phase, {
                databaseId: details?.databaseId ?? "session",
                migration: details?.migration,
                finalDatabase: index === pendingDirectories.length - 1,
              }),
            observePath,
          });
        let previousTurn: Promise<void> = tasksTurn;
        const sessionRuns = pendingDirectories.map((cwd, index) => {
          const run = prepareDirectory(cwd, index, previousTurn);
          void run.catch(() => undefined);
          previousTurn = run;
          return run;
        });
        try {
          const tasksPath = getTasksIndexDatabasePath();
          await observePath(tasksPath);
          currentSampler.start();
          await prepareHostStorage(
            tasksPath,
            (phase, migration) =>
              report("preparing_host_storage", phase, { databaseId: "tasks-index", migration }),
            abort.signal,
          );
          markTasksStoragePrepared(tasksPath);
          trace("prepare:tasks-index");
          report("preparing_session_storage", "checking");
          grantTasksTurn();
          for (const [index, run] of sessionRuns.entries()) {
            try {
              await run;
            } catch (error) {
              if (!isStorageTurnTimeout(error) || abort.signal.aborted) throw error;
              // A long migration held the turn beyond the CLI handshake budget: prepare this directory
              // again on its own, and let later directories (which also timed out) follow sequentially.
              await prepareDirectory(pendingDirectories[index]!, index);
            }
          }
        } catch (error) {
          denyTasksTurn();
          sessionAbort.abort();
          await Promise.allSettled(sessionRuns);
          throw error;
        } finally {
          abort.signal.removeEventListener("abort", forwardAbort);
        }
        trace("prepare:session-storage");
        report("starting_services");
        await options.initializeServices();
        trace("services:ready");
      } catch (error) {
        try {
          options.onFailure(error);
        } catch {
          /* Diagnostic failure must not mask the original error. */
        }
        throw error;
      } finally {
        currentSampler.stop();
        coordinator.updateDisk(currentSampler.snapshot());
      }
    },
  });
  return {
    coordinator,
    dispose: () => {
      abort.abort();
      sampler?.stop();
    },
  };
}
