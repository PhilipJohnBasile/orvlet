import type { LaunchMarks } from "@orvlet/shared";

export function shouldReportLaunchToInput(state: {
  isStartupRenderBlocked: boolean;
  welcomeScreenOpen: boolean;
  alreadyReported: boolean;
}): boolean {
  // Prohibition of cleaning = RootStartupLoading Returns and entrance boxes;welcome While the door is banned, it shows the login page, no input box,Not counted"can enter".
  return !state.alreadyReported && !state.isStartupRenderBlocked && !state.welcomeScreenOpen;
}

export function readRendererLaunchTimings(): {
  marks: LaunchMarks | null;
  rendererStart: number;
  reactCommit: number;
} | null {
  const w = window as Window & {
    __ORVLET_LAUNCH_MARKS__?: LaunchMarks | null;
    __ORVLET_RENDERER_START__?: number;
    __ORVLET_REACT_COMMIT_AT__?: number;
  };
  const rendererStart = w.__ORVLET_RENDERER_START__;
  const reactCommit = w.__ORVLET_REACT_COMMIT_AT__;
  if (typeof rendererStart !== "number" || typeof reactCommit !== "number") {
    return null;
  }
  return { marks: w.__ORVLET_LAUNCH_MARKS__ ?? null, rendererStart, reactCommit };
}
