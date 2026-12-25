// Render projection of the Git facts the status line shows (specs/tui.md, "Status line"). The CLI owns
// Git and the GitHub CLI; this hook only asks the loader the TUI was given. One request on start, one
// after each turn ends and one when the shown items change; never a timer and never a retry.
import type { TuiGitStatus, TuiGitStatusLoader } from "@orvlet/contracts";
import React from "react";
import type { TuiStatusLineItem } from "./app-preferences.js";

const GIT_ITEMS: readonly TuiStatusLineItem[] = ["branch", "changes", "pr"];

export function useTuiGitStatus(
  loader: TuiGitStatusLoader | undefined,
  items: readonly TuiStatusLineItem[],
  busy: boolean,
): TuiGitStatus | undefined {
  const [status, setStatus] = React.useState<TuiGitStatus | undefined>();
  const wanted = items.some((item) => GIT_ITEMS.includes(item));
  const wantsPullRequest = items.includes("pr");
  // `busy` is in the dependencies: a turn that just ended may have committed, switched branch or opened a
  // pull request, and nothing is read while a turn runs.
  React.useEffect(() => {
    if (!loader || !wanted || busy) return undefined;
    const controller = new AbortController();
    void Promise.resolve()
      .then(() => loader({ pullRequest: wantsPullRequest }, controller.signal))
      .then((next) => {
        if (!controller.signal.aborted) setStatus(next);
      })
      .catch(() => {
        // The status line simply has nothing to show; the failure is not an error for the user.
        if (!controller.signal.aborted) setStatus(undefined);
      });
    return () => controller.abort();
  }, [loader, wanted, wantsPullRequest, busy]);
  return wanted ? status : undefined;
}
