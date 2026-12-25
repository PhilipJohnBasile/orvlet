// Latest test run projection for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only unwraps the
// snapshot run; no pane state is written.
export interface LatestTestRunInput<TRun> {
  testSnapshot: { run?: TRun | null } | null | undefined;
}

export function resolveLatestTestRun<TRun>({ testSnapshot }: LatestTestRunInput<TRun>) {
  const latestTestRun = testSnapshot?.run ?? null;
  return { latestTestRun };
}
