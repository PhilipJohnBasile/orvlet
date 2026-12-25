// A built Orvlet Engine for process tests: usable only when it is newer than every engine source
// file, so a stale build from an older checkout is skipped instead of failing on missing features.
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

async function newestSourceTime(dir: string): Promise<number> {
  let newest = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, await newestSourceTime(path));
    else if (entry.name.endsWith(".swift")) newest = Math.max(newest, (await stat(path)).mtimeMs);
  }
  return newest;
}

/** The binary when it exists and was built after the last engine source change, else null. */
export async function freshEngineBinary(binary: string, root = process.cwd()): Promise<string | null> {
  const built = await stat(binary).then((info) => info.mtimeMs, () => null);
  if (built === null) return null;
  if (process.env.ORVLET_ENGINE_TEST_BINARY) return binary;
  const sources = join(root, "packages/desktop/native/orvlet-engine/Sources");
  return built >= (await newestSourceTime(sources)) ? binary : null;
}
