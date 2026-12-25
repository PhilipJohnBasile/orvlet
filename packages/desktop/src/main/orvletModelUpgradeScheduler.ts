/**
 * Row 2666: after the app starts for a new runtime, older downloaded models are upgraded in the background.
 * The check reads each installed model's Hub repository again; an older revision is downloaded beside the installed
 * copy and swapped in only after every file verifies, and the previous revision stays as a backup. The result is
 * persisted so every window and a later launch show what the last check did. No prompt or model is loaded.
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import type {
  OrvletEngineModel,
  OrvletEngineModelUpgrades,
  OrvletEngineModelUpgradeCheck,
  OrvletEngineModelUpgradeResult,
} from "@orvlet/shared/orvlet-engine";
import { orvletEngineModelUpgradesSchema } from "@orvlet/shared/orvlet-engine";
/**
 * The two supervisor operations this scheduler needs, declared as a local port instead of importing
 * `OrvletEngineSupervisor` from `./orvletEngine.js`: that module reaches this one back through
 * `orvletEngineRequests.ts`, so naming its type here would close an import cycle.
 */
interface SupervisorLibrary {
  unavailableReason(): Promise<string | null>;
  library(
    method: "modelDetails" | "upgradeModel" | "listDownloads",
    params?: Record<string, unknown>,
  ): Promise<unknown>;
  listModels(refresh?: boolean): Promise<OrvletEngineModel[]>;
}

const UPGRADE_POLL_MS = 1_000;
const UPGRADE_TIMEOUT_MS = 15 * 60_000;

export interface ModelUpgradeScheduler {
  /** The last persisted check, with `running` reflecting the in-flight one. */
  status(): OrvletEngineModelUpgrades;
  /** Runs the check and the upgrades now (the Check now button and the first-run timer both call this). */
  checkNow(): Promise<OrvletEngineModelUpgrades>;
  /** Schedules one check per runtime version (and at most once a day), after the window has settled. */
  scheduleFirstRun(): void;
  waitForIdle(): Promise<unknown> | undefined;
}

const EMPTY = (runtimeVersion: string): OrvletEngineModelUpgrades => ({
  runtimeVersion,
  checkedAt: 0,
  running: false,
  items: [],
  upgraded: [],
});

export function createModelUpgradeScheduler(options: {
  supervisor: SupervisorLibrary;
  dataRoot: string;
  runtimeVersion: string;
  log?: { info(message: string, detail?: unknown): void; warn(message: string, detail?: unknown): void };
  /** Fixtures point this at the real Hub; the default is the app's data folder. */
  stateFile?: string;
  /** Wait this long after launch before reaching the Hub (default 20 s). */
  firstRunDelayMs?: number;
}): ModelUpgradeScheduler {
  const file = options.stateFile ?? join(options.dataRoot, "model-upgrades.json");
  const runtimeVersion = options.runtimeVersion;
  let state: OrvletEngineModelUpgrades = readState() ?? EMPTY(runtimeVersion);
  let running: Promise<OrvletEngineModelUpgrades> | null = null;

  function readState(): OrvletEngineModelUpgrades | null {
    try {
      const parsed = orvletEngineModelUpgradesSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  function writeState(next: OrvletEngineModelUpgrades): void {
    state = next;
    try {
      mkdirSync(options.dataRoot, { recursive: true });
      writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
    } catch (error) {
      options.log?.warn("[model-upgrades] the state file could not be written", error);
    }
  }

  async function installed(entry: OrvletEngineModel): Promise<{ folder: string; repository: string; revision: string; format: string } | null> {
    if (entry.source !== "orvlet" || !entry.repository || entry.format === "diffusers") return null;
    const folder = basename(entry.path);
    try {
      const record = JSON.parse(readFileSync(join(entry.path, ".orvlet-model.json"), "utf8")) as {
        repository?: unknown;
        revision?: unknown;
        source?: unknown;
      };
      if (record.repository !== entry.repository || typeof record.revision !== "string") return null;
      return { folder, repository: entry.repository, revision: record.revision, format: entry.format };
    } catch {
      return null;
    }
  }

  /**
   * The Engine catalog can omit a downloaded folder it does not support. A background upgrade is
   * about the downloaded bytes, not whether this build can load them, so any folder with a valid
   * `.orvlet-model.json` record is still considered. The record is the same one `installed()` reads.
   */
  function scannedDownloadedModels(): OrvletEngineModel[] {
    const root = join(options.dataRoot, "models");
    let names: string[];
    // After the first upgrade the folder is a link into `.revisions`, so a symlink counts too.
    try { names = readdirSync(root).filter((name) => !name.startsWith(".")); }
    catch { return []; }
    const models: OrvletEngineModel[] = [];
    for (const name of names) {
      const folder = join(root, name);
      try {
        const record = JSON.parse(readFileSync(join(folder, ".orvlet-model.json"), "utf8")) as { repository?: unknown; revision?: unknown; source?: unknown };
        if (typeof record.repository !== "string" || !record.repository.trim() || typeof record.revision !== "string" || !record.revision) continue;
        const format = readdirSync(folder).some((file) => file.toLowerCase().endsWith(".gguf")) ? "gguf" : "mlx";
        models.push({ path: folder, source: "orvlet", repository: record.repository, format } as unknown as OrvletEngineModel);
      } catch { /* no record: not a downloaded model */ }
    }
    return models;
  }

  async function check(automatic: boolean): Promise<OrvletEngineModelUpgrades> {
    const reason = await options.supervisor.unavailableReason();
    if (reason) {
      if (!automatic) throw new Error(reason);
      return { ...state, runtimeVersion, running: false };
    }
    if (running) return running;
    running = (async () => {
      const items: OrvletEngineModelUpgradeCheck[] = [];
      const upgraded: OrvletEngineModelUpgradeResult[] = [];
      writeState({ ...state, runtimeVersion, running: true });
      let models: OrvletEngineModel[] = [];
      try {
        models = await options.supervisor.listModels(true);
      } catch (error) {
        options.log?.warn("[model-upgrades] the model library could not be listed", error);
      }
      // The catalog can list a downloaded folder with an empty/unknown format. The record's own
      // mlx/gguf answer is authoritative for the upgrade call, so merge it over the catalog entry.
      const byPath = new Map(models.map((model) => [model.path, model]));
      for (const scanned of scannedDownloadedModels()) {
        byPath.set(scanned.path, { ...byPath.get(scanned.path), ...scanned } as OrvletEngineModel);
      }
      models = [...byPath.values()];
      for (const model of models) {
        const record = await installed(model);
        if (!record) continue;
        const item: OrvletEngineModelUpgradeCheck = {
          folder: record.folder,
          repository: record.repository,
          installedRevision: record.revision,
          latestRevision: null,
          upgradeAvailable: false,
        };
        try {
          const details = (await options.supervisor.library("modelDetails", {
            repository: record.repository,
            format: record.format,
            source: "huggingface",
          })) as { revision?: string };
          item.latestRevision = details.revision ?? null;
          item.upgradeAvailable = Boolean(details.revision && details.revision !== record.revision);
          items.push(item);
          if (!item.upgradeAvailable || !details.revision) continue;
          try {
            const started = (await options.supervisor.library("upgradeModel", {
              source: "huggingface",
              repository: record.repository,
              id: record.folder,
              format: record.format,
            })) as { id?: string };
            const deadline = Date.now() + UPGRADE_TIMEOUT_MS;
            let outcome: { phase?: string; error?: string | null; note?: string | null } | undefined;
            while (started.id && Date.now() < deadline) {
              const downloads = (await options.supervisor.library("listDownloads")) as {
                id: string;
                phase: string;
                error?: string | null;
                note?: string | null;
              }[];
              const current = downloads.find((download) => download.id === started.id);
              if (current && ["completed", "failed", "cancelled"].includes(current.phase)) {
                outcome = current;
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, UPGRADE_POLL_MS));
            }
            if (outcome && outcome.phase === "completed") {
              upgraded.push({
                folder: record.folder,
                fromRevision: record.revision,
                toRevision: details.revision,
                note: outcome.note ?? "The previous revision is kept as a backup.",
              });
            } else if (outcome && outcome.phase === "failed") {
              upgraded.push({
                folder: record.folder,
                fromRevision: record.revision,
                toRevision: details.revision,
                error: outcome.error ?? "The upgrade download failed.",
              });
            } else {
              upgraded.push({
                folder: record.folder,
                fromRevision: record.revision,
                toRevision: details.revision,
                error: "The upgrade did not finish; check Downloads.",
              });
            }
          } catch (error) {
            upgraded.push({
              folder: record.folder,
              fromRevision: record.revision,
              toRevision: details.revision,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        } catch (error) {
          item.error = error instanceof Error ? error.message : String(error);
          items.push(item);
        }
      }
      const next: OrvletEngineModelUpgrades = {
        runtimeVersion,
        checkedAt: Date.now(),
        running: false,
        items,
        upgraded,
      };
      writeState(next);
      options.log?.info(
        `[model-upgrades] checked ${items.length} models, upgraded ${upgraded.filter((entry) => !entry.error).length}`,
      );
      return next;
    })().finally(() => {
      running = null;
    });
    return running;
  }

  return {
    status: () => ({ ...state, runtimeVersion, running: running !== null }),
    checkNow: () => check(false),
    waitForIdle: () => running ?? undefined,
    scheduleFirstRun: () => {
      const fresh = state.runtimeVersion !== runtimeVersion;
      const recent = Date.now() - state.checkedAt < 24 * 60 * 60 * 1000;
      if (!fresh && recent) return;
      const timer = setTimeout(() => void check(true).catch((error) => options.log?.warn("[model-upgrades] check failed", error)),
        options.firstRunDelayMs ?? 20_000);
      (timer as { unref?: () => void }).unref?.();
    },
  };
}
