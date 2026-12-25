import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activateDirectoryAtomically } from "./atomic-directory.js";
import { scanPluginContent, type PluginContentScan } from "./content-scan.js";

export interface PreparedPluginContent {
  root: string;
  stateDigest: string;
  metadataDigest: string;
  plugins: Array<{ id: string; path: string; scan: PluginContentScan }>;
}
export async function stagePluginContent(input: {
  ids: string[]; stateDigest: string; metadataDigest: string;
  resolveSource: (id: string) => Promise<{ path: string; cleanup?: () => Promise<void> }>;
}): Promise<PreparedPluginContent> {
  if (input.ids.length > 16) throw new Error("Content review supports at most 16 dependency plugins.");
  const root = await mkdtemp(join(tmpdir(), "orvlet-plugin-review-"));
  const prepared: PreparedPluginContent = { root, stateDigest: input.stateDigest, metadataDigest: input.metadataDigest, plugins: [] };
  try {
    for (const [index, id] of input.ids.entries()) {
      const source = await input.resolveSource(id);
      try {
        // Scan before copying to bound acquired local content and refuse links.
        const sourceScan = await scanPluginContent(source.path);
        if (!sourceScan.complete) {
          prepared.plugins.push({ id, path: "", scan: sourceScan });
          continue;
        }
        const path = join(root, String(index));
        const activation = await activateDirectoryAtomically({ sourcePath: source.path, targetPath: path });
        await activation.finalize();
        const scan = await scanPluginContent(path);
        if (scan.digest !== sourceScan.digest) throw new Error("Plugin content changed while preparing the review.");
        prepared.plugins.push({ id, path, scan });
      } finally { await source.cleanup?.(); }
    }
    return prepared;
  } catch (error) { await disposePreparedPluginContent(prepared); throw error; }
}
export async function disposePreparedPluginContent(prepared: PreparedPluginContent): Promise<void> {
  await rm(prepared.root, { recursive: true, force: true });
}
