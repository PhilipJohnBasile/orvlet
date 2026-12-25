/** Local preflight preserves retained settings and refuses unsafe implicit startup work. */
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { ManagedEngineStore } from "./managedEngineStore.js";
import { ownedDirectory, regularFileIfPresent } from "./managedOllamaPaths.js";

const settingsSchema = z.object({
  server: z.object({ distributed_inference_enabled: z.literal(false).optional(), server_aliases: z.array(z.string()).min(1) }),
  model: z.object({ model_dirs: z.array(z.string()).optional(), model_dir: z.string().nullable().optional() }).optional(),
  cache: z.object({ ssd_cache_dir: z.string().nullable().optional() }).optional(),
  logging: z.object({ log_dir: z.string().nullable().optional() }).optional(),
  mcp: z.object({ config_path: z.string().nullable().optional() }).optional(),
});

export function omlxRuntimeEnvironment(root: string): NodeJS.ProcessEnv {
  return { HOME: join(root, "home"), OMLX_BASE_PATH: join(root, "data"), HF_HOME: join(root, "hf"),
    HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1",
    XDG_CACHE_HOME: join(root, "cache"), TMPDIR: join(root, "tmp"), PYTHONDONTWRITEBYTECODE: "1" };
}

export async function ensureOmlxRuntime(store: ManagedEngineStore): Promise<void> {
  const root = store.engineDirectory("omlx");
  let entries = 0;
  const inspect = async (path: string): Promise<void> => {
    for (const name of await readdir(path)) {
      if (++entries > 20_000) throw new Error("oMLX retained data exceeds the bounded startup inspection; data was preserved.");
      const full = join(path, name);
      const info = await lstat(full);
      if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))) throw new Error("oMLX retained runtime paths contain a link or special file; data was preserved.");
      if (info.isDirectory()) await inspect(full);
    }
  };
  for (const name of ["home", "data", "models", "hf", "cache", "tmp"]) {
    await ownedDirectory(join(root, name));
    // Models may be large and are never traversed or changed by lifecycle operations.
    if (name !== "models") await inspect(join(root, name));
  }
  const settingsPath = join(root, "data", "settings.json");
  await regularFileIfPresent(settingsPath);
  const initial = { server: { distributed_inference_enabled: false, server_aliases: ["127.0.0.1"] },
    model: { model_dirs: [join(root, "models")] }, huggingface: { hf_cache_enabled: false } };
  await writeFile(settingsPath, JSON.stringify(initial), { flag: "wx", mode: 0o600 }).catch((e: NodeJS.ErrnoException) => { if (e.code !== "EEXIST") throw e; });
  const bytes = await readFile(settingsPath);
  if (bytes.length > 2 * 1024 ** 2) throw new Error("oMLX settings exceed the startup size limit.");
  const settings = settingsSchema.parse(JSON.parse(bytes.toString("utf8")));
  const modelPaths = settings.model?.model_dirs?.length ? settings.model.model_dirs : settings.model?.model_dir ? [settings.model.model_dir] : [];
  if (modelPaths.some((path) => path !== join(root, "models"))) throw new Error("oMLX retained model directories differ from the owned model path. Start refused to overwrite settings or touch external volumes.");
  if (settings.server.server_aliases.some((v) => v !== "127.0.0.1" && v !== "localhost")
    || settings.mcp?.config_path || settings.cache?.ssd_cache_dir || settings.logging?.log_dir) {
    throw new Error("oMLX retained settings enable external runtime paths, aliases or MCP startup. Data was preserved; review settings before Start.");
  }
  for (const name of ["hf_download_tasks.json", "ms_download_tasks.json"]) {
    const path = join(root, "data", name);
    await regularFileIfPresent(path);
    const saved = await readFile(path, "utf8").catch((e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return "[]"; throw e; });
    if (saved.length > 2 * 1024 ** 2 || !Array.isArray(JSON.parse(saved)) || JSON.parse(saved).length) throw new Error("oMLX has retained download tasks. Start refused to resume network work; tasks were preserved.");
  }
  const manifests = join(root, "home", ".omlx", "cluster", "runtime");
  const names = await readdir(manifests).catch((e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return []; throw e; });
  if (names.length) throw new Error("oMLX retained cluster runtime manifests require inspection; Start did not signal any process.");
}
