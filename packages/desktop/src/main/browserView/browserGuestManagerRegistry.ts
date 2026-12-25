/**
 * Module registry for the window-owned BrowserGuestManager (same shape as
 * `supervisedTabRecovery.ts`): the Local Host's delete proxy posts the deleted task ids to main,
 * and the host-response handler forgets those tasks' browser recordings without the manager ever
 * being imported into this seam (the manager module pulls Electron in; this one does not).
 */
export interface TaskRecordingReleaser {
  /** Forget every browser recording made inside one of these tasks (row 3212). */
  forgetTaskRecordings: (taskIds: readonly string[]) => void;
}

let activeReleaser: TaskRecordingReleaser | undefined;

export function setBrowserRecordingReleaser(releaser: TaskRecordingReleaser | undefined): void {
  activeReleaser = releaser;
}

export function getBrowserRecordingReleaser(): TaskRecordingReleaser | undefined {
  return activeReleaser;
}
