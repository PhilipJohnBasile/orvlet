/** Ollama's owned build and retained data paths; never follow an existing directory link. */
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedEngineId, ManagedEngineBuild } from "@orvlet/shared/managed-engine-installs";
import type { ManagedEngineStore } from "./managedEngineStore.js";
import { ownedDirectory, regularFileIfPresent } from "./managedEngineOwnedPaths.js";
export { ownedDirectory, regularFileIfPresent } from "./managedEngineOwnedPaths.js";

export async function prepareOllamaBuild(store: ManagedEngineStore, revision: string, engine: ManagedEngineId = "ollama"): Promise<string> {
  await ownedDirectory(store.engineDirectory(engine));
  await regularFileIfPresent(join(store.engineDirectory(engine), "install.json"));
  await regularFileIfPresent(join(store.engineDirectory(engine), "last-install.log"));
  const canonical = store.buildDirectory(engine, revision);
  if (engine !== "lmstudio-llmster") {
    try {
      await mkdir(canonical, { mode: 0o700 });
      return canonical;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  // Unknown attempts are retained. A fresh, exclusive sibling lets the user retry safely.
  const attempt = `${canonical}--${randomUUID()}`;
  await mkdir(attempt, { mode: 0o700 });
  return attempt;
}

export async function ensureOllamaDataDirectories(store: ManagedEngineStore): Promise<void> {
  const keyRoot = join(store.engineDirectory("ollama"), "home", ".ollama");
  await ownedDirectory(keyRoot);
  await regularFileIfPresent(join(keyRoot, "id_ed25519"));
  await regularFileIfPresent(join(keyRoot, "id_ed25519.pub"));
  await ownedDirectory(join(store.engineDirectory("ollama"), "models"));
}

/** Notices outlive revision folders and model removal; never write through a directory link. */
export async function ensureOllamaLicenseDirectory(engineDirectory: string): Promise<string> {
  const path = join(engineDirectory, "licenses");
  await ownedDirectory(path);
  return path;
}


/** Bind a recorded attempt to its engine and artifact; never accept an arbitrary install path. */
export function recordedBuildDirectory(store: ManagedEngineStore, engine: ManagedEngineId, build: ManagedEngineBuild): string {
  const canonical = store.buildDirectory(engine, build.revision);
  if (build.installPath === canonical) return canonical;
  const suffix = build.installPath.slice(canonical.length);
  if (!build.installPath.startsWith(canonical) || !/^--[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(suffix)) {
    const type = engine === "lmstudio-llmster" ? "private artifact attempt" : "installation attempt";
    throw new Error(`Removal refused: the build record does not identify a reviewed Orvlet-owned ${type} directory.`);
  }
  return build.installPath;
}
