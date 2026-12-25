# Open shell command observations in the diff pane

## Scope

The existing Bash `diff_paths` observation remains the sole source of shell command file patches.
It observes only explicitly selected, already-existing workspace text files through separate
approved Read operations. This change adds a path from a validated, bounded changed-file patch in
the persisted `bash_output` result to the existing workspace code viewer's patch tab.

The renderer owns no filesystem reads and makes no fresh request. It uses the same `onOpenCodeViewer`
callback as file summaries, with a `patch` source containing the observed patch, workspace path and
display title. Unchanged and unavailable observations do not offer an action. The inline observation
details remain available in the tool result.

## Boundaries

- The nested Read permission, workspace identity, selected-path limits, secret/private path checks,
  file identity checks and patch-size limit remain owned by the existing Bash observer.
- Opening a diff displays only the patch already present in the tool result; it does not reread the
  path or imply that the shell command was the exclusive author.
- The regular workspace code-viewer route remains the sole owner of diff-pane state and workspace
  scoping. Shell observation does not create a second panel or tab store.
- When the callback is unavailable, the observation remains readable inline and the action is absent.

## Acceptance

1. A changed observation with a patch offers an “Open diff” action.
2. Activating it routes the exact validated patch, observed file path and a shell-command title to
   the existing code viewer callback.
3. Unchanged observations, unavailable observations and invalid observation payloads offer no action.
4. The renderer performs no file or repository access.
5. When the stored patch is truncated, the diff tab title retains a visible truncation cue.
