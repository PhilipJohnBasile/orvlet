/** Relative IPC names keep macOS Unix sockets short without leaving the existing private runtime root. */
import { mlxServeRuntimeEnvironment } from "./managedMlxServeRuntime.js";
export function vllmMetalRuntimeEnvironment(root: string, ipc = "../tmp"): NodeJS.ProcessEnv {
  return { ...mlxServeRuntimeEnvironment(root), VLLM_HOST_IP: "127.0.0.1", VLLM_LOGGING_CONFIG_PATH: join(root, "home", ".orvlet-vllm-logging.json"), VLLM_NO_USAGE_STATS: "1", VLLM_PLUGINS: "metal,gguf_metal,metal_model_metadata,metal_draft_context_limit", VLLM_METAL_USE_MLX: "1",
    // The manager starts the API and its workers in <engine>/<revision>; ../tmp is the preflighted private runtime directory.
    VLLM_RPC_BASE_PATH: ipc };
}

import { lstat, mkdtemp, readdir, rmdir, unlink, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
/** A fresh IPC directory belongs to one manager-owned child; orphaned/unrecognized data is never adopted. */
export async function createVllmIpc(root: string): Promise<{ relativePath: string; cleanup(): Promise<void> }> {
  const directory = await mkdtemp(join(root, "tmp", "vi-"));
  const original = await lstat(directory);
  return { relativePath: relative(join(root, "revision"), directory), async cleanup() {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || info.ino !== original.ino || info.dev !== original.dev) throw new Error("vLLM IPC directory ownership changed; data was preserved.");
    const names = await readdir(directory);
    if (names.length > 1000) throw new Error("vLLM IPC directory exceeds its bound; data was preserved.");
    for (const name of names) {
      const entry = await lstat(join(directory, name));
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(name) || !entry.isSocket() || entry.nlink !== 1 || entry.uid !== original.uid) throw new Error("vLLM IPC directory contains unrecognized data; everything was preserved.");
    }
    for (const name of names) await unlink(join(directory, name));
    await rmdir(directory);
  } };
}

/** Derived configuration only: existing unknown/edited files and all prior log content are preserved. */
export async function prepareVllmLogging(root: string): Promise<void> {
  const path = join(root, "home", ".orvlet-vllm-logging.json");
  const config = JSON.stringify({ version: 1, disable_existing_loggers: false,
    formatters: { plain: { format: "%(asctime)s %(levelname)s %(name)s %(message)s" } },
    handlers: { console: { class: "logging.StreamHandler", formatter: "plain", stream: "ext://sys.stderr" },
      retained: { class: "logging.FileHandler", formatter: "plain", filename: join(root, "home", "vllm-server.log"), mode: "a" } },
    loggers: { vllm: { level: "INFO", handlers: ["console", "retained"], propagate: false }, vllm_metal: { level: "INFO", handlers: ["console", "retained"], propagate: false } } }) + "\n";
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (info) {
    if (!info.isFile() || info.nlink !== 1 || info.size > 65536 || await readFile(path, "utf8") !== config) throw new Error("vLLM logging configuration is linked or changed; it was preserved.");
  } else await writeFile(path, config, { flag: "wx", mode: 0o600 });
}
