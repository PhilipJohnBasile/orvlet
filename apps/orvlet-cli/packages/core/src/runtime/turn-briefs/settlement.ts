import type { AgentRuntimeInternal } from "../internal.js";
import { cancelTurnBriefs } from "./generation.js";
import { briefState, TurnBriefPolicyError } from "./state.js";

/** Called inside the existing mutation admission, before branch/filesystem/foreground changes. */
export async function settleTurnBriefs(runtime: AgentRuntimeInternal, timeoutMs = 2_000): Promise<void> {
  const state = briefState(runtime);
  cancelTurnBriefs(runtime);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        // A job can append its cancelled entry after its former ready write settles.
        await Promise.allSettled([...state.jobs.values()].flatMap((job) => job.promise ? [job.promise] : []));
        await state.writes;
        await state.ownerCheck?.();
      })(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new TurnBriefPolicyError("Turn brief storage is still settling. Retry the operation explicitly.")), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch {
    throw new TurnBriefPolicyError("Turn brief storage could not settle. The operation was not started; retry explicitly.");
  } finally {
    if (timer) clearTimeout(timer);
  }
}
