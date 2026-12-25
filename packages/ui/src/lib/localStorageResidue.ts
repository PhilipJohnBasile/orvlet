import type { IPlatformService } from "@orvlet/shared";
import { logger } from "@/logger.js";

const PURGE_DELAY_MS = 500;

let timer: ReturnType<typeof setTimeout> | null = null;

/**
 * After a deletion removed entries from localStorage, asks the platform to rewrite its files so the
 * removed values leave the disk (specs/task-history-deletion.md, "App window storage"). Several
 * deletions in a row (a bulk delete) share one rewrite.
 */
export function purgeLocalStorageResidueSoon(platform: Pick<IPlatformService, "purgeLocalStorageResidue"> | null | undefined): void {
  const purge = platform?.purgeLocalStorageResidue;
  if (!purge) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    purge.call(platform).then(
      (result) => {
        if (!result.purged) logger.warn("[local-storage-residue] Local storage residue was not purged", { reason: result.reason });
      },
      (error: unknown) => logger.warn("[local-storage-residue] Local storage residue purge failed", error),
    );
  }, PURGE_DELAY_MS);
}
