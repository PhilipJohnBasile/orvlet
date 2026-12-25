import { acquireFileLock } from "@orvlet/shared/node";
import { dirname, join } from "node:path";

const RETRY_DELAYS_MS = [100, 200, 400, 800, 1_600, 3_200] as const;
const OWNERLESS_GRACE_MS = 1_000;
const MAX_WAIT_MS = 30 * 60_000;

/** Serializes runtime mutations for every Host instance sharing this data root. */
export async function withManagedRuntimeOperationLock<T>(
  runtimeRoot: string,
  operation: () => Promise<T>,
): Promise<T> {
  const lockPath = join(dirname(runtimeRoot), "managed-runtimes-operation");
  const release = await acquireFileLock(lockPath, RETRY_DELAYS_MS, OWNERLESS_GRACE_MS, MAX_WAIT_MS);
  try {
    return await operation();
  } finally {
    await release();
  }
}
