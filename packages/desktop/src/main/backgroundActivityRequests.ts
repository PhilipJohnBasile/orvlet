import { constants, watch, watchFile, unwatchFile } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename, dirname } from "node:path";
import {
  parseBackgroundActivityRequest,
  type BackgroundActivityRequest,
} from "@orvlet/shared/background-activity";

// Enough room for all 16,000 characters of local instructions even with JSON escapes.
// Only the preset and the ID may leave Main.
const MAX_BYTES = 128 * 1024;

export async function readBackgroundActivityRequest(path: string): Promise<BackgroundActivityRequest | null> {
  try {
    const entry = await lstat(path);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > MAX_BYTES) return null;
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const file = await handle.stat();
      if (!file.isFile() || file.nlink !== 1 || file.dev !== entry.dev || file.ino !== entry.ino || file.size > MAX_BYTES) return null;
      const bytes = Buffer.alloc(file.size + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== file.size) return null;
      const record = JSON.parse(bytes.toString("utf8", 0, bytesRead)) as {
        backgroundActivityRequestId?: unknown;
        backgroundActivity?: { profile?: unknown };
      };
      return parseBackgroundActivityRequest({ id: record.backgroundActivityRequestId, profile: record.backgroundActivity?.profile });
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

// Observe the directory so an atomic rename does not detach the listener from the next file.
export function watchBackgroundActivityRequests(path: string, invalidate: () => void): () => void {
  let close: () => void;
  const fallback = () => {
    watchFile(path, { persistent: false, interval: 3000 }, invalidate);
    close = () => unwatchFile(path, invalidate);
  };
  try {
    const watcher = watch(dirname(path), { persistent: false }, (_event, name) => {
      if (!name || name === basename(path)) invalidate();
    });
    watcher.once("error", () => {
      watcher.close();
      fallback();
    });
    close = () => watcher.close();
  } catch {
    fallback();
  }
  return () => close();
}
