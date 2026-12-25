/** Local GGUF admission and sandbox projection; mutable state stays in the existing manager. */
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { ensureRapidRuntime, rapidRuntimeEnvironment } from "./managedRapidRuntime.js";
import { mtplxSandboxCommand } from "./managedMtplxRuntime.js";
export { ensureRapidRuntime as ensureMistralRuntime };
export async function validateMistralModel(path: string, roots: readonly string[]): Promise<void> {
  if (!isAbsolute(path) || !path.endsWith(".gguf") || path.includes(";") || await realpath(path) !== resolve(path)) throw new Error("Choose one canonical local GGUF file, without shard separators.");
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size < 24) throw new Error("The selected local GGUF file is missing, linked or incomplete.");
  const canonical = await Promise.all(roots.map(root => realpath(root).catch(() => undefined)));
  if (!canonical.some(root => root && path.startsWith(root + sep))) throw new Error("Choose an existing GGUF inside a configured Model library folder.");
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(8); await file.read(header, 0, 8, 0);
    if (header.toString("ascii", 0, 4) !== "GGUF" || ![2, 3].includes(header.readUInt32LE(4))) throw new Error("The selected file has no supported GGUF header.");
  } finally { await file.close(); }
}
export function mistralRuntimeEnvironment(root: string): NodeJS.ProcessEnv {
  const env = rapidRuntimeEnvironment(root);
  for (const key of Object.keys(env)) if (key.startsWith("RAPID_") || key.startsWith("PYTHON")) delete env[key];
  return { ...env, PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" };
}
export function mistralSandboxCommand(root: string, argv: readonly string[], model: string): string[] {
  const command = mtplxSandboxCommand(root, argv, dirname(model));
  // Inference needs only loopback TCP; no MCP/helper UNIX socket connection is admitted.
  command[2] = command[2]!.replace(' (remote unix-socket)', '');
  return command;
}
