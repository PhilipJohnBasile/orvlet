// The free space on the volume that holds a local path, read with statfs. Used by Settings >
// Model library's fits-this-Mac verdict (ledger row 2301) so a large build's download is compared
// with the disk it would land on. Local only, asynchronous, and undefined when the volume cannot be
// read: a missing reading is unknown, not zero.
import { statfs } from "node:fs/promises";

export async function readFreeDiskBytes(path: string): Promise<number | undefined> {
  try {
    const stats = await statfs(path);
    const free = stats.bavail * stats.bsize;
    return Number.isFinite(free) && free > 0 ? Math.floor(free) : undefined;
  } catch {
    return undefined;
  }
}
