/** Runtime resources belong to the existing managed child, never an independent process or install owner. */
import { lstat, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureMlxServeRuntime, mlxServeRuntimeEnvironment, validateMlxServeModel } from "./managedMlxServeRuntime.js";

export async function validateSglangModel(path: string, roots: readonly string[]): Promise<void> {
  try { await validateMlxServeModel(path, roots); } catch (error) {
    if (error instanceof Error) throw new Error(error.message.replaceAll("native mlx-serve", "SGLang"), { cause: error });
    throw error;
  }
}

export function sglangRuntimeEnvironment(root: string, tmpdir: string): NodeJS.ProcessEnv {
  return { ...mlxServeRuntimeEnvironment(root), TMPDIR: tmpdir, SGLANG_USE_MLX: "1", SGLANG_PLUGINS: ",",
    SGLANG_ENABLE_HEALTH_ENDPOINT_GENERATION: "0", SGLANG_LOGGING_CONFIG_PATH: join(root, "home", ".orvlet-sglang-logging.json") };
}

export async function prepareSglangRuntime(root: string): Promise<{ tmpdir: string; cleanup(): Promise<void> }> {
  // Upstream uses absolute NamedTemporaryFile names for Unix sockets. Refuse before launching or creating resources.
  if (Buffer.byteLength(join(root, "tmp", "sg-XXXXXX", "tmpXXXXXXXX")) >= 103) throw new Error("SGLang's private temporary path exceeds the macOS Unix socket limit; choose a shorter application data path. No engine was started.");
  await ensureMlxServeRuntime(root);
  const path = join(root, "home", ".orvlet-sglang-logging.json");
  const config = JSON.stringify({ version: 1, disable_existing_loggers: false,
    formatters: { plain: { format: "%(asctime)s %(levelname)s %(name)s %(message)s" } },
    handlers: { console: { class: "logging.StreamHandler", formatter: "plain", stream: "ext://sys.stderr" },
      retained: { class: "logging.FileHandler", formatter: "plain", filename: join(root, "home", "sglang-server.log"), mode: "a" } },
    root: { level: "INFO", handlers: ["console", "retained"] } }) + "\n";
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (info) {
    if (!info.isFile() || info.nlink !== 1 || info.size > 65536 || await readFile(path, "utf8") !== config) throw new Error("SGLang logging configuration is linked or changed; it was preserved.");
  } else await writeFile(path, config, { flag: "wx", mode: 0o600 });
  const directory = await mkdtemp(join(root, "tmp", "sg-")); const original = await lstat(directory);
  return { tmpdir: directory, async cleanup() {
    const current = await lstat(directory);
    if (!current.isDirectory() || current.isSymbolicLink() || current.ino !== original.ino || current.dev !== original.dev) throw new Error("SGLang temporary directory ownership changed; data was preserved.");
    const names = await readdir(directory); const sockets: string[] = [];
    if (names.length > 1000) throw new Error("SGLang temporary directory exceeds its cleanup bound; data was preserved.");
    for (const name of names) {
      const entry = await lstat(join(directory, name));
      if (entry.isSocket() && /^tmp[a-z0-9_]{8}$/u.test(name) && entry.nlink === 1 && entry.uid === original.uid) sockets.push(name);
      else if (entry.isSymbolicLink() || (!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1))) throw new Error("SGLang temporary directory contains unrecognized data; everything was preserved.");
    }
    for (const name of sockets) await unlink(join(directory, name));
    // Ordinary runtime files/directories remain user data. Never adopt or prune this namespace on a later run.
    await rmdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOTEMPTY") throw error; });
  } };
}
