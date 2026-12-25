/** Public first-run initialization, owned by the existing install operation, without model loading. */
import { randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startOwnedProcess, type OutputTail, type SpawnProcess } from "./managedEngineProcess.js";

export async function initializeLlmster(options: {
  code: string; home: string; profile: string; env: NodeJS.ProcessEnv;
  signal: AbortSignal; tail: OutputTail; spawnProcess?: SpawnProcess;
}): Promise<{ pid: number; port: number }> {
  const profile = options.profile.replace("(deny network*)", '(deny network*)(allow network-bind (local ip "localhost:*"))(allow network-inbound (local ip "localhost:*"))')
    + '(deny file-read-data (regex #".*\\.(gguf|safetensors)$"))';
  const owned = startOwnedProcess(["/usr/bin/sandbox-exec", "-p", profile, join(options.code, "llmster"), "--start-timestamp", `orvlet-install-${randomUUID()}`], {
    cwd: options.code, env: options.env, spawnProcess: options.spawnProcess, onLine: line => options.tail.push(line),
  });
  let admitted: { pid: number; port: number } | undefined;
  let failure: unknown;
  try {
    const deadline = Date.now() + 60_000;
    for (;;) {
      options.signal.throwIfAborted();
      if (owned.exit || !owned.pid) throw new Error("llmster initialization exited before private instance admission.");
      const path = join(options.home, ".lmstudio", ".internal", "http-server.json");
      const info = await lstat(path).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
      if (info) {
        if (!info.isFile() || info.nlink !== 1 || info.size > 8192) throw new Error("Invalid llmster initialization record.");
        const record = JSON.parse(await readFile(path, "utf8"));
        if (record?.pid !== owned.pid || !Number.isInteger(record?.port) || record.port < 1 || record.port > 65535) throw new Error("llmster initialization record does not name the owned instance.");
        if (owned.exit) throw new Error("llmster exited during initialization admission.");
        admitted = { pid: owned.pid, port: record.port };
        break;
      }
      if (Date.now() >= deadline) throw new Error("llmster private initialization timed out; data was preserved.");
      await delay(100, undefined, { signal: options.signal });
    }
  } catch (error) { failure = error; }
  await owned.terminate(3000);
  if (!owned.exit) throw new Error("llmster initialization exit was not observed; installation was not accepted.", { cause: failure });
  if (!admitted) throw failure ?? new Error("llmster initialization was not admitted.");
  return admitted;
}
