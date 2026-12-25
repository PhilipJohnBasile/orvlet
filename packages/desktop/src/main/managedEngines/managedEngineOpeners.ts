// Open web UI and Show full log of the managed engine manager (specs/managed-engine-installs-row-1631.md).
// The renderer names only an engine; Main builds the loopback URL or knows the log file.
import type { ManagedEngineId, ManagedEngineRecipe } from "@orvlet/shared/managed-engine-installs";
import type { ManagedEngineManagerDependencies } from "./managedEngineContract.js";
import type { EngineState } from "./managedEngineStatusView.js";

export function createManagedEngineOpeners(input: {
  recipeFor(raw: unknown): ManagedEngineRecipe;
  stateOf(engine: ManagedEngineId): EngineState;
  baseUrl(recipe: ManagedEngineRecipe): string;
  dependencies: ManagedEngineManagerDependencies;
  log: ManagedEngineManagerDependencies["logger"];
}) {
  const { recipeFor, stateOf, baseUrl, dependencies, log } = input;
  return {
    async openWebUi(raw: unknown): Promise<{ url: string }> {
      const recipe = recipeFor(raw);
      if (!recipe.webUiPath) throw new Error(`${recipe.name} has no reviewed web UI.`);
      const state = stateOf(recipe.engine);
      // Only the loopback address of a server this manager started and saw become ready; the
      // renderer never sends a URL, and a user's own engine on the same port is never opened.
      if (!state.server || state.serverState !== "running") {
        throw new Error(`Start Orvlet's ${recipe.name} first; its web UI opens only while it runs.`);
      }
      if (!dependencies.openExternal) throw new Error("This build cannot open a browser.");
      const url = `${baseUrl(recipe)}${recipe.webUiPath}`;
      await dependencies.openExternal(url);
      log.info(`[managed-engines] opened the ${recipe.engine} web UI at ${url}`);
      return { url };
    },
    async openLog(raw: unknown): Promise<void> {
      const recipe = recipeFor(raw);
      const path = stateOf(recipe.engine).logPath;
      if (!path) throw new Error(`There is no failed ${recipe.name} install log to show.`);
      if (!dependencies.openPath) throw new Error("This build cannot open files.");
      const problem = await dependencies.openPath(path);
      if (problem) throw new Error(`The log could not be opened: ${problem}`);
    },
  };
}
