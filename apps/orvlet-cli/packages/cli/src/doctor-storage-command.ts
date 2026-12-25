// `orvlet doctor --storage [--fix|--dry-run]` (specs/storage-maintenance.md): report each local database's
// size and reclaimable bytes; with --fix compact them through a temporary copy, with --dry-run say what
// would happen. Local only. An open database, too little free space or a changed file is refused.
import { homedir } from "node:os";
import { join } from "node:path";
import type { RunContext } from "@orvlet/shared-types";
import { compactDatabase, formatStorageReport, reportStorage } from "@orvlet/shared/storage-maintenance";

export function runDoctorStorageCommand(ctx: RunContext, flags: { fix: boolean; dryRun: boolean }): number {
  const dataRoot = process.env.ORVLET_STORAGE_DIR?.trim() || join(homedir(), ".orvlet");
  const infos = reportStorage(dataRoot);
  for (const line of formatStorageReport(infos, dataRoot)) ctx.stdout.write(`${line}\n`);
  if (!flags.fix && !flags.dryRun) {
    ctx.stdout.write("Nothing was changed. Run with --dry-run to see what compaction would do, or --fix to compact.\n");
    return 0;
  }
  let failed = 0;
  for (const info of infos) {
    if (info.error || info.reclaimableBytes === 0) continue;
    const outcome = compactDatabase(info.path, { dryRun: flags.dryRun && !flags.fix });
    ctx.stdout.write(`${outcome.status}: ${info.path.slice(dataRoot.length + 1)}: ${outcome.message}\n`);
    if (outcome.status === "failed") failed += 1;
  }
  ctx.stdout.write("Old backups are never deleted by this command.\n");
  return failed > 0 ? 1 : 0;
}
