import { recordedBuildDirectory } from "./managedOllamaPaths.js";
/** Installation admission belongs to the manager; the broker still owns and signals its child. */
import { realpath, lstat, stat } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import type { ManagedEngineRecipe } from "@orvlet/shared/managed-engine-installs";
import { validateComfyTree } from "./managedComfyTree.js";
import type { ManagedEngineManager, ManagedEngineLaunchProcess } from "./managedEngineContract.js";
import { managedEngineExecutable, sha256File } from "./managedEngineInstaller.js";
import type { ManagedEngineStore } from "./managedEngineStore.js";
import type { EngineState } from "./managedEngineStatusView.js";

const ISOLATED_DIRECT_LAUNCH_BUILD_KINDS: ReadonlySet<ManagedEngineRecipe["buildKind"]> = new Set([
  "release-llmster",
  "go-ollama",
  "python-venv",
  "python-omlx",
  "python-rapid",
  "python-vllm-metal",
  "python-sglang",
  "python-mlx-lm",
  "python-mtplx",
  "release-mlx-serve",
  "release-mistralrs",
]);

export function createManagedEngineLaunchAdmission(options: {
  store: ManagedEngineStore;
  recipes: readonly ManagedEngineRecipe[];
  stateOf(recipe: ManagedEngineRecipe): EngineState;
  serialize<T>(run: () => Promise<T>): Promise<T>;
  quitting(): boolean;
  onChange(): void;
}) {
  const { store } = options;
  const classify = async (argv: readonly string[]) => {
    const file = argv[0];
    if (!file) throw new Error("The start command is empty.");
    const root = await realpath(store.root).catch(() => resolve(store.root));
    const executable = resolve(file);
    const canonical = await realpath(executable).catch(() => executable);
    const inside = (path: string, parent: string) => path === parent || path.startsWith(parent + sep);
    const path = inside(executable, resolve(store.root)) ? executable : canonical;
    if (!inside(path, resolve(store.root)) && !inside(path, root)) return undefined;
    const name = relative(inside(path, resolve(store.root)) ? resolve(store.root) : root, path).split(sep)[0];
    const recipe = options.recipes.find((entry) => entry.engine === name);
    if (!recipe) throw new Error("The saved command names an unrecognized managed installation.");
    return { recipe, executable, canonical, root };
  };
  const validate = async (match: NonNullable<Awaited<ReturnType<typeof classify>>>, verifyHash = true) => {
    const { recipe, executable, canonical } = match;
    if (ISOLATED_DIRECT_LAUNCH_BUILD_KINDS.has(recipe.buildKind)) {
      throw new Error(`Managed ${recipe.name} must be started from Managed engines so its isolated home, models and loopback environment are preserved.`);
    }
    const read = await store.read(recipe.engine);
    if (read.kind !== "ok") throw new Error("The saved managed build command is unavailable: its install record is missing or damaged.");
    if (read.record.removalPending) throw new Error("The saved managed build command is unavailable: removal is incomplete. Retry Remove first.");
    const build = [read.record.current, read.record.previous].find((entry) => entry?.executablePath === executable);
    if (!build) throw new Error("The saved managed build command is unavailable: this build was removed or replaced. Update the enrollment after reinstalling.");
    const directory = recordedBuildDirectory(store, recipe.engine, build);
    const engineInfo = await lstat(store.engineDirectory(recipe.engine));
    if (engineInfo.isSymbolicLink() || !engineInfo.isDirectory()
      || await realpath(build.installPath) !== directory || build.installPath !== directory
      || build.executablePath !== managedEngineExecutable(recipe, directory)
      || !recipe.revisions.some((entry) => entry.commit === build.revision && entry.tag === build.tag)
      || build.sourceUrl !== recipe.sourceUrl || build.recipeVersion !== recipe.recipeVersion
      || canonical !== executable
      || !(await stat(executable)).isFile()
      || (verifyHash && await sha256File(executable) !== build.executableSha256)) {
      throw new Error("The saved managed build command is unavailable: its ownership or executable has changed.");
    }
    if (recipe.buildKind === "python-venv") {
      await validateComfyTree(build, false);
    }
  };
  const blocked = (state: EngineState) => {
    if (options.quitting()) throw new Error("Orvlet is quitting; the managed engine was not started.");
    if (state.operation) throw new Error("The managed engine is being changed; its saved command is unavailable.");
    if (state.enrolledLaunch) throw new Error("A memory-lease launch of this managed engine is starting or running. Stop it and wait for exit first.");
    if (state.server) throw new Error("The managed engine is already owned by its manager. Stop it first.");
  };
  return {
    async enrolledCommandUnavailableReason(argv: readonly string[]): Promise<string | undefined> {
      try {
        const match = await classify(argv);
        if (!match) return undefined;
        blocked(options.stateOf(match.recipe));
        await validate(match, false);
        // An operation may have reserved the engine while the filesystem checks were pending.
        blocked(options.stateOf(match.recipe));
        return undefined;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code ? "The saved managed build command is unavailable: its files cannot be verified." : error instanceof Error ? error.message : String(error);
      }
    },
    async launchEnrolledEngine(argv: readonly string[], spawn: (argv: readonly string[]) => ManagedEngineLaunchProcess): Promise<ManagedEngineLaunchProcess> {
      const match = await classify(argv);
      if (!match) return spawn(argv);
      const state = options.stateOf(match.recipe);
      blocked(state);
      const token = Symbol("enrolled managed launch");
      state.enrolledLaunch = token;
      options.onChange();
      const release = () => {
        if (state.enrolledLaunch !== token) return;
        delete state.enrolledLaunch;
        options.onChange();
      };
      let spawned = false;
      try {
        return await options.serialize(async () => {
          if (options.quitting() || state.operation) throw new Error("The managed engine is being changed or Orvlet is quitting; launch was refused.");
          await validate(match);
          if (options.quitting() || state.operation || state.server) throw new Error("The managed engine became unavailable before launch.");
          const child = spawn(argv);
          spawned = true;
          // Keep admission even if the broker later fails sampling, unenrolls or disposes.
          child.onExit(release);
          return child;
        });
      } catch (error) {
        if (!spawned) release();
        throw error;
      }
    },
  };
}

/** The production broker wiring and owner-composition tests share this admission port. */
export function managedEngineBrokerLaunchOptions(
  manager: Pick<ManagedEngineManager, "launchEnrolledEngine" | "enrolledCommandUnavailableReason">,
  spawn: (argv: readonly string[]) => ManagedEngineLaunchProcess,
) {
  return {
    spawnEngine: (argv: readonly string[]) => manager.launchEnrolledEngine(argv, spawn),
    startCommandUnavailableReason: (argv: readonly string[]) => manager.enrolledCommandUnavailableReason(argv),
  };
}
