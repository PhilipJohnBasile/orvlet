import { recordedBuildDirectory } from "./managedOllamaPaths.js";
/** Recovery is an explicit manager command, never an automatic startup install or directory adoption. */
import { lstat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { MANAGED_ENGINE_INCOMPLETE_MARKER, type ManagedEngineBuild, type ManagedEngineRecipe, type ManagedEngineRecord } from "@orvlet/shared/managed-engine-installs";
import type { ManagedEngineStore } from "./managedEngineStore.js";
import { validateRemovalBuild } from "./managedEngineRemoval.js";

export const OLLAMA_FINALIZATION_PENDING = "Installation finalization pending. Press Start, Roll back, Update or Remove to validate and recover the recorded Ollama build.";

const buildsOf = (record: ManagedEngineRecord) => [record.current, record.previous].filter((build): build is ManagedEngineBuild => !!build);

export async function recordedOllamaFinalizationPending(store: ManagedEngineStore, record: ManagedEngineRecord): Promise<boolean> {
  for (const build of buildsOf(record)) {
    const present = await lstat(join(recordedBuildDirectory(store, record.engine, build), MANAGED_ENGINE_INCOMPLETE_MARKER)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (present) return true;
  }
  return false;
}

export async function recoverRecordedOllamaBuilds(store: ManagedEngineStore, recipe: ManagedEngineRecipe, record: ManagedEngineRecord): Promise<void> {
  if (record.removalPending || !await recordedOllamaFinalizationPending(store, record)) return;
  const builds = buildsOf(record);
  if (builds.length === 2 && builds[0]!.revision === builds[1]!.revision) throw new Error("Managed engine finalization refused: duplicate recorded build identity.");
  // Validate all references first: a malformed previous build cannot cause partial marker cleanup.
  for (const build of builds) await validateRemovalBuild(store, recipe, record, build);
  for (const build of builds) {
    await validateRemovalBuild(store, recipe, record, build);
    try {
      await unlink(join(recordedBuildDirectory(store, record.engine, build), MANAGED_ENGINE_INCOMPLETE_MARKER));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Managed engine finalization could not remove the recorded marker. The build and pointers were preserved; retry the explicit action.", { cause: error });
    }
  }
}
