import { recordedBuildDirectory } from "./managedOllamaPaths.js";
import { assertNoLlmsterWeights } from "./managedLlmsterRecipe.js";
import { validateComfyTree, removeComfyTree } from "./managedComfyTree.js";
/** Bounded file removal; Main's manager owns admission, process exit and recovery state. */
import { sha256File } from "./managedEngineFileHash.js";
import { validateOmlxTree, removeOmlxTree } from "./managedOmlxTree.js";
import { lstat, readFile, readdir, rmdir, unlink, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { MANAGED_ENGINE_INCOMPLETE_MARKER } from "@orvlet/shared/managed-engine-installs";
import type { ManagedEngineBuild, ManagedEngineRecipe, ManagedEngineRecord } from "@orvlet/shared/managed-engine-installs";
import type { ManagedEngineStore } from "./managedEngineStore.js";

async function inspect(path: string, kind: "directory" | "file", missing = false): Promise<boolean> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (missing && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return false;
  if (info.isSymbolicLink() || (kind === "directory" ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)) {
    throw new Error("Removal refused: a managed installation path is linked or has an unexpected type.");
  }
  return true;
}

export async function validateRemovalRoot(store: ManagedEngineStore, recipe: ManagedEngineRecipe): Promise<void> {
  await inspect(store.root, "directory");
  if (await realpath(store.root) !== resolve(store.root)) throw new Error("Removal refused: the managed root has a linked ancestor.");
  await inspect(store.engineDirectory(recipe.engine), "directory");
  await inspect(join(store.engineDirectory(recipe.engine), "install.json"), "file");
}

export async function validateRemovalBuild(
  store: ManagedEngineStore, recipe: ManagedEngineRecipe, record: ManagedEngineRecord, build: ManagedEngineBuild,
): Promise<void> {
  await validateRemovalRoot(store, recipe);
  const directory = recordedBuildDirectory(store, recipe.engine, build);
  const binary = recipe.buildKind === "release-mistralrs" ? "mistralrs" : recipe.buildKind === "go-ollama" ? "ollama" : recipe.buildKind === "release-mlx-serve" ? "mlx-serve" : "llama-server";
  const executable = recipe.buildKind === "release-llmster" ? join(directory, "code", "llmster") : (recipe.buildKind === "python-venv" || recipe.buildKind === "python-omlx" || (recipe.buildKind === "python-rapid" || recipe.buildKind === "python-vllm-metal" || (recipe.buildKind === "python-sglang" || recipe.buildKind === "python-mlx-lm")) || recipe.buildKind === "python-mtplx") ? join(directory, "venv", "bin", "python") : join(directory, "bin", binary);
  if (!recipe.revisions.some((revision) => revision.commit === build.revision && revision.tag === build.tag)
    || build.sourceUrl !== recipe.sourceUrl || build.recipeVersion !== recipe.recipeVersion
    || build.installPath !== directory || build.executablePath !== executable) {
    throw new Error("Removal refused: the build record does not identify a reviewed Orvlet-owned installation.");
  }
  if (record.modelPath) {
    const model = await realpath(record.modelPath).catch(() => resolve(record.modelPath!));
    if (model === directory || model.startsWith(directory + sep)) throw new Error("Removal refused: the selected model is inside the build folder.");
  }
  if (recipe.buildKind === "release-llmster") {
    const data = join(store.engineDirectory(recipe.engine), "data") + sep;
    if (!build.llmsterHome?.startsWith(data) || resolve(build.llmsterHome) !== build.llmsterHome || !/^[-a-f0-9]{36}\/home$/u.test(build.llmsterHome.slice(data.length)) || !build.daemonVersion || build.revision !== `sha512-${build.artifact?.sha512}`) throw new Error("Invalid llmster private HOME or artifact record.");
  }
  const retry = record.removalPending === true;
  if (!await inspect(directory, "directory", retry)) return;
  if (recipe.buildKind === "python-venv") {
    const marker = join(directory, MANAGED_ENGINE_INCOMPLETE_MARKER);
    if (await inspect(marker, "file", true) && ((await lstat(marker)).size !== 41 || await readFile(marker, "utf8") !== `${build.revision}\n`)) throw new Error("ComfyUI recorded marker changed; data was preserved.");
    await validateComfyTree(build, retry);
    await verifyExecutable(executable, build, retry);
    return;
  }
  if (recipe.buildKind === "release-llmster") {
    const marker = join(directory, MANAGED_ENGINE_INCOMPLETE_MARKER);
    const expectedMarker = `${build.revision}\n`;
    if (
      await inspect(marker, "file", true) &&
      ((await lstat(marker)).size !== Buffer.byteLength(expectedMarker, "utf8") ||
        await readFile(marker, "utf8") !== expectedMarker)
    ) {
      throw new Error("llmster finalization marker changed.");
    }
    await validateOmlxTree(build, retry);
    await verifyExecutable(executable, build, retry);
    await assertNoLlmsterWeights(directory);
    return;
  }
  const names = await readdir(directory);
  const recorded = [record.current, record.previous].some((entry) => entry?.revision === build.revision);
  const hasMarker = names.includes(MANAGED_ENGINE_INCOMPLETE_MARKER);
  if (hasMarker && recorded) {
    const marker = join(directory, MANAGED_ENGINE_INCOMPLETE_MARKER);
    await inspect(marker, "file");
    const info = await lstat(marker);
    if (info.nlink !== 1 || info.size !== 41 || await readFile(marker, "utf8") !== `${build.revision}\n`) {
      throw new Error("Managed engine finalization refused: the recorded build marker is unrecognized or linked.");
    }
  }
  if ((recipe.buildKind === "python-omlx" || (recipe.buildKind === "python-rapid" || recipe.buildKind === "python-vllm-metal" || (recipe.buildKind === "python-sglang" || recipe.buildKind === "python-mlx-lm")) || (recipe.buildKind === "python-mtplx" || (recipe.buildKind === "release-mlx-serve" || recipe.buildKind === "release-mistralrs")))) {
    if (hasMarker && !recorded) throw new Error("oMLX marker is not claimed by the record.");
    await validateOmlxTree(build, retry);
    await verifyExecutable(executable, build, retry);
    return;
  }
  if (names.some((name) => name !== "bin" && name !== "LICENSE"
    && !(name === MANAGED_ENGINE_INCOMPLETE_MARKER && recorded))) {
    throw new Error("Removal refused: the build contains unrecognized files or user data.");
  }
  await inspect(join(directory, "LICENSE"), "file", retry);
  if (await inspect(join(directory, "bin"), "directory", retry)) {
    if ((await readdir(join(directory, "bin"))).some((name) => name !== binary)) {
      throw new Error("Removal refused: the executable folder contains unrecognized files or user data.");
    }
    await verifyExecutable(executable, build, retry);
  }
}

async function verifyExecutable(path: string, build: ManagedEngineBuild, retry: boolean): Promise<void> {
  if (await inspect(path, "file", retry) && await sha256File(path) !== build.executableSha256) {
    throw new Error("Removal refused: the managed executable has changed (SHA-256 mismatch).");
  }
}

async function allowMissing(action: () => Promise<void>): Promise<void> {
  try { await action(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function removeValidatedBuild(
  store: ManagedEngineStore, recipe: ManagedEngineRecipe, record: ManagedEngineRecord, build: ManagedEngineBuild,
): Promise<void> {
  await validateRemovalBuild(store, recipe, record, build);
  const directory = recordedBuildDirectory(store, recipe.engine, build);
  if (recipe.buildKind === "release-llmster") { if (await inspect(directory, "directory", true)) await removeOmlxTree(build); return; }
  if (recipe.buildKind === "python-venv") { await removeComfyTree(build); return; }
  if ((recipe.buildKind === "python-omlx" || (recipe.buildKind === "python-rapid" || recipe.buildKind === "python-vllm-metal" || (recipe.buildKind === "python-sglang" || recipe.buildKind === "python-mlx-lm")) || (recipe.buildKind === "python-mtplx" || (recipe.buildKind === "release-mlx-serve" || recipe.buildKind === "release-mistralrs")))) {
    if (await inspect(directory, "directory", true)) await removeOmlxTree(build);
    return;
  }
  await allowMissing(() => unlink(join(directory, MANAGED_ENGINE_INCOMPLETE_MARKER)));
  // Never recursively delete: an unexpected file leaves a recoverable failure.
  await allowMissing(() => unlink(join(directory, "bin", recipe.buildKind === "go-ollama" ? "ollama" : "llama-server")));
  await allowMissing(() => rmdir(join(directory, "bin")));
  await allowMissing(() => unlink(join(directory, "LICENSE")));
  await allowMissing(() => rmdir(directory));
}
