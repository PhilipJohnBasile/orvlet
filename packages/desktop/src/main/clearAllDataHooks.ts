// Work that must run before Delete All Data removes the data folder, for state outside it that the
// folder's files describe (the Spotlight items, specs/shortcuts-and-spotlight.md). Each hook gets at
// most 10 seconds; a failing hook never stops the deletion.
type ClearAllDataHook = () => Promise<void>;

const hooks = new Set<ClearAllDataHook>();
const HOOK_TIMEOUT_MS = 10_000;

export function registerBeforeClearAllData(hook: ClearAllDataHook): () => void {
  hooks.add(hook);
  return () => hooks.delete(hook);
}

export async function runBeforeClearAllDataHooks(logger: { error: (...args: unknown[]) => void }): Promise<void> {
  for (const hook of hooks) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        hook(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, HOOK_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      logger.error("[clear-all-data] a cleanup step failed:", error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
    }
  }
}
