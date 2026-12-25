import type { LaunchMarks } from "@orvlet/shared";

// Starting time(epoch ms):T0 The process is created / T1 main JS / T2 whenReady. T3 in loadWindow and note.
// It is a module, and it is avoided index.js of bootstrap Side effects chain traction (such as desktopHostProcess You should also read these signs.)
// process.getCreationTime is Electron to process extended API; node The environment (including a single test) does not exist, it is necessary to protect.
const launchCreatedAt =
  (typeof process.getCreationTime === "function" ? process.getCreationTime() : null) ?? Date.now();
const launchMainStart = Date.now();
let launchAppReady = launchMainStart;

export function markMainLaunchAppReady(): void {
  launchAppReady = Date.now();
}

export function getMainLaunchPartialMarks(): Omit<LaunchMarks, "loadUrl"> {
  return { createdAt: launchCreatedAt, mainStart: launchMainStart, appReady: launchAppReady };
}
