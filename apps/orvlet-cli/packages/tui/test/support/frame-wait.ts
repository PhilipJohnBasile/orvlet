// Waiting for a test-renderer frame (specs/tui.md, test notes): one monotonic deadline, not a pass
// count. Markdown highlighting runs in a worker; on a loaded machine the worker can be starved for
// seconds while the test keeps rendering, so a fixed number of short passes is not a time bound.

/** Generous on purpose: a frame that is truly wrong still fails, a slow machine does not. */
export const TUI_TEST_FRAME_DEADLINE_MS = 60_000;

export interface FrameWaitOptions {
  /** One render pass: yield (inside React's act), render, so the next capture can change. */
  step: () => Promise<void>;
  capture: () => string;
  predicate: (frame: string) => boolean;
  deadlineMs?: number;
  /** Monotonic milliseconds; injectable for tests of this helper. */
  now?: () => number;
}

export async function waitForFrameWhere(options: FrameWaitOptions): Promise<string> {
  const deadlineMs = options.deadlineMs ?? TUI_TEST_FRAME_DEADLINE_MS;
  const now = options.now ?? (() => performance.now());
  const deadline = now() + deadlineMs;
  let frame = options.capture();
  for (;;) {
    if (options.predicate(frame)) return frame;
    if (now() >= deadline) {
      throw new Error(`Frame did not settle within ${deadlineMs} ms. Last frame:\n${frame}`);
    }
    await options.step();
    frame = options.capture();
  }
}
