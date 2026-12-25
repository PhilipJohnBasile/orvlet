// Main's reader of the engine's usage by hour (specs/orvlet-engine.md, "Engine page", Usage): the
// request times of the engine log files, each file read again only when it changed. Electron-free.
import { readFile, stat } from "node:fs/promises";
import { engineRequestTimes, engineUsageByHour, type OrvletEngineUsage } from "@orvlet/shared/orvlet-engine-usage";

interface CachedFile {
  signature: string;
  times: number[];
}

export interface OrvletEngineUsageReader {
  read(now?: Date): Promise<OrvletEngineUsage>;
}

/** `logPath` is `{dataRoot}/engine/logs/engine.log`; its rotations `.1` and `.2` are read too. */
export function createOrvletEngineUsageReader(logPath: string): OrvletEngineUsageReader {
  const cache = new Map<string, CachedFile>();
  const timesOf = async (path: string): Promise<number[]> => {
    let signature: string;
    try {
      const info = await stat(path);
      if (!info.isFile()) return [];
      signature = `${info.ino}:${info.size}:${info.mtimeMs}`;
    } catch {
      cache.delete(path);
      return [];
    }
    const cached = cache.get(path);
    if (cached?.signature === signature) return cached.times;
    const times = engineRequestTimes(await readFile(path, "utf8").catch(() => ""));
    cache.set(path, { signature, times });
    return times;
  };
  return {
    async read(now = new Date()) {
      const files = await Promise.all([`${logPath}.2`, `${logPath}.1`, logPath].map(timesOf));
      return engineUsageByHour(files.flat(), now);
    },
  };
}
