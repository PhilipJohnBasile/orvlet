# Before and after screenshots for UI-visible changes

Applies when the diff changes something a user can see. Skip it for changes with no visible effect and
say so in one line; never fabricate or reuse screenshots from a different scenario.

1. **One scenario, two captures.** Pick the scenario that shows the change: the same screen, data,
   window size, theme and steps. Capture "before" from the base commit (a throwaway worktree of the
   merge base, never your branch with edits undone) and "after" from the branch head. A pair that
   differs in anything except the change is not evidence. Use the browser or app-control tools you
   already have; if the app cannot be run, say so rather than mocking the screen.
2. **Check what the image shows.** Open both files. No credentials, personal data, local paths or
   unrelated windows: the assets ref is readable by everyone who can read the repository.
3. **Publish to the review-only ref, not the branch.** The images must not enter the PR's diff.

       node scripts/pr-assets.mjs --pr <number> --scenario "<short name>" --before before.png --after after.png

   The script writes the images to `pr-<number>/<scenario>/` on an orphan `review-assets` branch
   (no shared history with the code; later runs append, so earlier URLs stay valid), without touching
   your working tree, index or current branch, and pushes it as a plain fast-forward, never forced.
   Keep the image files outside the repository while you work.
4. **Edit the existing PR body, do not rebuild it.** The script reads the current body, replaces only
   this scenario's `orvlet-review-assets` block (or appends one) and applies it with
   `gh pr edit --body-file`. Everything else, including text a reviewer or the user added, stays
   byte for byte. If you need other body edits, make them as separate targeted changes.
5. **Commit-pinned URLs.** Image links use `blob/<commit>/<path>?raw=true`, so they keep showing the
   same pixels if the ref later grows. Never link a branch name.
6. **Report** the scenario, how each capture was made, and the pushed commit. `review-assets` is never
   merged; deleting it after the PR merges is the user's call, since it breaks the images.

Pushing the ref and editing the body are remote mutations: they need the user's request or approval.
