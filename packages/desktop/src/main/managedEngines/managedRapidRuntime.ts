/** Local library admission is a read-only projection of existing saved roots, never a second model owner. */
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { ownedDirectory } from "./managedOllamaPaths.js";

export async function validateRapidModel(path: string, roots: readonly string[]): Promise<void> {
  if (!isAbsolute(path) || await realpath(path) !== resolve(path) || !(await lstat(path)).isDirectory()) throw new Error("Choose a canonical existing local model directory.");
  const canonicalRoots = await Promise.all(roots.map((root) => realpath(root).catch(() => undefined)));
  if (!canonicalRoots.some((root) => root && path.startsWith(root + sep))) throw new Error("Choose a model inside a configured Model library folder.");
  const readJson = async (name: string) => {
    const file = join(path, name); const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 32 * 1024 ** 2) throw new Error("Model metadata is linked, missing or exceeds the local inspection limit.");
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Model metadata is not a JSON object.");
    return value as Record<string, unknown>;
  };
  const config = await readJson("config.json");
  const tokenizer = await readJson("tokenizer_config.json");
  if (config.auto_map || tokenizer.auto_map || typeof config.model_type !== "string") throw new Error("Model needs remote code or lacks a model type; managed Rapid-MLX did not authorize it.");
  const names = await readdir(path);
  if (names.length > 10000) throw new Error("Model directory exceeds the bounded inspection limit.");
  let weights = names.filter((name) => name.endsWith(".safetensors"));
  if (names.includes("model.safetensors.index.json")) {
    const index = await readJson("model.safetensors.index.json");
    if (!index.weight_map || typeof index.weight_map !== "object" || Array.isArray(index.weight_map)) throw new Error("Model shard index is invalid.");
    weights = [...new Set(Object.values(index.weight_map))].map((value) => {
      if (typeof value !== "string" || !/^[^/\\]+\.safetensors$/u.test(value) || value.includes("..")) throw new Error("Model shard index names an external file.");
      return value;
    });
  }
  if (!weights.length) throw new Error("No local safetensors weights are installed in this model directory.");
  for (const name of weights) {
    const info = await lstat(join(path, name));
    if (!info.isFile() || info.isSymbolicLink() || info.size < 8) throw new Error("A local model weight is missing or linked; no model was fetched.");
  }
  if (!names.includes("tokenizer.json") && !names.includes("tokenizer.model")) throw new Error("The local tokenizer is missing; no tokenizer was fetched.");
}

export async function ensureRapidRuntime(root: string): Promise<void> {
  let entries = 0;
  const inspect = async (path: string): Promise<void> => {
    for (const name of await readdir(path)) {
      if (++entries > 20000) throw new Error("Rapid-MLX retained runtime data exceeds the bounded startup inspection; data was preserved.");
      const full = join(path, name); const info = await lstat(full);
      if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))) throw new Error("Rapid-MLX retained runtime data contains a link or special file; data was preserved.");
      if (info.isDirectory()) await inspect(full);
    }
  };
  for (const name of ["home", "hf", "cache", "tmp"]) { await ownedDirectory(join(root, name)); await inspect(join(root, name)); }
}
export function rapidRuntimeEnvironment(root: string): NodeJS.ProcessEnv {
  return { HOME: join(root, "home"), TMPDIR: join(root, "tmp"), XDG_CACHE_HOME: join(root, "cache"), HF_HOME: join(root, "hf"),
    HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1",
    RAPID_MLX_TELEMETRY: "0", RAPID_MLX_DISABLE_VERSION_CHECK: "1", RAPID_MLX_DISABLE_MODEL_DOWNLOADS: "1", PYTHONDONTWRITEBYTECODE: "1" };
}
/** sandbox-exec is an exec wrapper: the existing process/watchdog PID remains the listener owner. */
export function rapidSandboxCommand(root: string, argv: readonly string[]): string[] {
  const literal = JSON.stringify(root);
  return ["/usr/bin/sandbox-exec", "-p", `(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*") (remote unix-socket))(deny file-write*)(allow file-write* (subpath ${literal}) (literal "/dev/null"))`, ...argv];
}
