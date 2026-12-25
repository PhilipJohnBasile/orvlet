import type { IPlatformService } from "@orvlet/shared";
import { useBackgroundActivityStore } from "./backgroundActivityStore.js";

type RequestSource = Pick<IPlatformService, "getBackgroundActivityRequest" | "onBackgroundActivityRequestChanged">;

export function subscribeBackgroundActivityRequests(platform: RequestSource): (() => void) | undefined {
  if (!platform.getBackgroundActivityRequest || !platform.onBackgroundActivityRequestChanged) return;
  let revision = 0;
  let disposed = false;
  let baseline: ReturnType<typeof useBackgroundActivityStore.getState> | undefined;
  const refresh = async () => {
    if (disposed) return;
    const current = ++revision;
    // Rename and metadata notifications can overlap. Keep the first read's view of local choices.
    baseline ??= useBackgroundActivityStore.getState();
    try {
      const request = await platform.getBackgroundActivityRequest?.();
      if (!request || disposed || revision !== current) return;
      const latest = useBackgroundActivityStore.getState();
      latest.acceptRequest(request, latest !== baseline);
    } catch {
      // Keep the local choice when the window is closing or Main is unavailable.
    } finally {
      if (revision === current) baseline = undefined;
    }
  };
  const unsubscribe = platform.onBackgroundActivityRequestChanged(refresh);
  void refresh();
  return () => {
    disposed = true;
    unsubscribe();
  };
}
