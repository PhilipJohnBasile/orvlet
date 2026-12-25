// The outbound connection audit log of this Mac (specs/offline-mode.md, "Audit log"): every Orvlet
// process appends to one JSONL file next to the desktop settings file; the Host reads it for
// Settings. Reading never changes it.
import { readFile } from "node:fs/promises";
import { desktopSettingsFileFromEnv, networkAuditFilePath } from "@orvlet/shared/offline-guard";
import { parseNetworkAuditLines, type NetworkAuditView } from "@orvlet/shared/offline-mode";

export function createNetworkAuditAccess(options: { env?: NodeJS.ProcessEnv; filePath?: string } = {}) {
  const file = options.filePath ?? networkAuditFilePath(desktopSettingsFileFromEnv(options.env));
  const readLines = async (path: string) => readFile(path, "utf8").catch(() => "");
  return {
    async read(request: { limit?: number } = {}): Promise<NetworkAuditView> {
      const limit = Math.max(1, Math.min(2_000, request.limit ?? 500));
      const entries = [
        ...parseNetworkAuditLines(await readLines(`${file}.1`)),
        ...parseNetworkAuditLines(await readLines(file)),
      ];
      return { file, entries: entries.slice(-limit).reverse() };
    },
  };
}
