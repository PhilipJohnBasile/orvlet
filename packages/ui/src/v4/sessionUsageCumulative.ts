// Session usage cumulative projection for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only unwraps the
// snapshot usage; no pane state is written.
export interface SessionUsageCumulativeInput<TUsage> {
  snapshot: { usage?: { cumulative?: TUsage } } | null | undefined;
}

export function resolveSessionUsageCumulative<TUsage>({ snapshot }: SessionUsageCumulativeInput<TUsage>) {
  const sessionUsageCumulative = snapshot?.usage?.cumulative;
  return { sessionUsageCumulative };
}
