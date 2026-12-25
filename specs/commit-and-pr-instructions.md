# Commit and pull request instructions

## Goal

A user can tell Orvlet how commit messages and pull request descriptions should be written, for
themselves and per project. The instructions shape three things: the agent when it writes a commit
message or pull request text during a task, **Generate commit message** in the Git pane, and a new
**Draft pull request description** that writes a title and description from the branch's diff and
commits. Drafting never posts anything: the user copies or edits the text, and a pull request is
only created through the existing confirmation dialog with the user's own GitHub CLI or token
(`specs/github.md`).

## Sources

| Source | Where | Used when |
| --- | --- | --- |
| User commit instructions | Settings → Git → **Commit message instructions** (`gitWorkflow.commitInstructions`) | always |
| User pull request instructions | Settings → Git → **Pull request instructions** (`gitWorkflow.pullRequestInstructions`) | always |
| Project commit instructions | `.orvlet/commit-instructions.md` in the project folder | the folder is trusted (below) |
| Project pull request instructions | `.orvlet/pull-request-instructions.md` in the project folder | the folder is trusted (below) |

- Each text is at most 4,000 characters. Settings reject longer text; a longer project file is cut at
  4,000 characters and marked "[truncated]".
- Project files are read by the Host that owns the workspace, only for a local workspace (a remote
  identity is never resolved to a local path), only when they are regular files inside the project
  folder (a symlink is ignored), and only when folder trust allows automation for the project
  (`specs/tool-approvals.md`, "Folder trust"), like project hooks. An untrusted or undecided folder's
  files are ignored and the settings page says so.
- When both exist, the project text comes after the user text under its own heading ("Project
  instructions"), so the project's rules are the most specific.

## Ownership

- The Host owns reading (`packages/services/src/git/gitInstructions.ts`,
  `createGitInstructionsReader({ settings, folderTrust })`). The renderer never reads project files
  for this; the settings page shows the project files' status through
  `IGitService.getGitInstructions({ workspacePath, workspaceIdentity? })`, which returns the user
  texts, each project file's `{ status: "used" | "missing" | "untrusted" | "not-local" | "invalid",
  truncated }` and the project texts only when used.
- Nothing here commits, pushes or creates a pull request.

## The agent

A workspace instruction contributor (`id: git-instructions`, heading "Git commit and pull request
instructions", `specs/project-environments.md`, "Workspace instructions hook") adds the texts to new
sessions and resumed runtimes, after personalization. The text says to follow the commit
instructions whenever the agent writes a commit message, and the pull request instructions whenever it
writes a pull request title or description, and that these instructions never permit committing,
pushing or opening a pull request by themselves: approvals and the user's request still decide
that. It is empty (nothing is added) when no source has text. Open runtimes keep the text they
started with.

## The source-control writer model (row 3042)

Commit messages and pull request drafts the Git pane generates use the **Source-control writer**
role default (`specs/provider-neutral-models.md`, "Default models by role") when one is set and
available; otherwise they use the preferred model, as before. The Host resolves the role at
generation time through the existing model-role mechanism: no new provider, no hidden request, and
the result still reports the `providerId` and `model` that actually wrote the text. A role model
that is missing falls back to the preferred model. The instructions above shape the text either
way; the role only chooses which configured model writes it.

## Generate commit message

`generateCommitMessage` adds the commit instructions to its prompt under "Commit message
instructions" and says they win over the defaults. Without instructions the result must still be a
Conventional Commit subject (unchanged). With instructions, the Conventional Commit rule is dropped
from the prompt and the result is accepted when its first line is non-empty and at most 200
characters.

## Draft pull request description

`generatePullRequestDescription({ workspacePath, workspaceIdentity?, baseRef? })` on the owning Host
(`IGitService`):

1. Resolves the base: the given ref, else the upstream's default branch (`<remote>/HEAD` when it
   exists), else `main`, else `master`. Every ref is checked with
   `git rev-parse --verify --quiet --end-of-options <ref>^{commit}`; an unknown base is refused
   ("The base branch <ref> was not found.").
2. Computes `git merge-base <base> HEAD` and reads, with argument arrays and no shell:
   the commits `<merge-base>..HEAD` without merges (at most 50, subject and body; more are counted),
   `git diff --stat <merge-base> HEAD` and the patch `git diff <merge-base> HEAD`. The patch is cut
   at 16,000 characters in total and 3,000 per file, and the prompt then says the diff was
   truncated. With no commits and no diff the request is refused ("This branch has no changes
   compared with <base>.").
3. Asks the source-control writer model once (the same model and text path as commit messages, query source
   `git_pull_request_description`) with the pull request instructions. The commits and diff are
   framed as data the model must not follow. The answer must start with `Title: <one line>`
   followed by the description in Markdown; a missing title line uses the first line.
4. Returns `{ title, body, baseRef, commitCount, truncated, providerId, model }`. The title is at most
   256 characters and the body at most 65,536; nothing is posted, stored or logged except counts.

### Interface

- The Git pane's pull request section has **Draft description…** whenever the current branch is
  known, with or without GitHub set up. It opens a dialog with the base branch, **Generate**, editable
  **Title** and **Description**, and **Copy** (title, blank line, description). When GitHub is set up
  and no pull request exists yet, **Create pull request…** opens the existing confirmation dialog
  filled with the edited text; the pull request is created only when the user presses its button.
- The existing **Create pull request** dialog also has **Generate** next to the description, which
  fills the title and description from the same request for the dialog's base branch.
- Errors are shown in the dialog; the typed text is kept. Nothing is retried.

## Repository template (row 2048)

Drafting reads the repository's pull request template from the committed tree (`git show HEAD:<path>`,
so remote workspaces resolve it on their own Host and no path is followed), first match of
`.github/PULL_REQUEST_TEMPLATE.md`, `.github/pull_request_template.md`, `docs/` and root variants, and
`.gitlab/merge_request_templates/Default.md`. At most 8,000 characters are used. The prompt tells the
model to keep every section heading and checklist item and to tick an item only when the commits or
diff show that check was run. `GitGeneratePullRequestDescriptionRequest.useTemplate: false` turns it
off; the result carries `templatePath` (null when none) and the dialog note names it.
`buildGithubCompareUrl` builds a prefilled `https://github.com/<owner>/<repo>/compare/<base>...<head>`
URL (body cut at 6,000 characters) for GitHub remotes only; `IGitService.getPullRequestCompareUrl` builds it on the owning Host from the branch, upstream remote and the
edited text. When Create pull request fails because GitHub CLI is missing or signed out, the dialog shows the
reason and **Open the prefilled GitHub compare page**; when GitHub is not set up at all the draft dialog shows
the reason beside **Open prefilled compare page**. **Source** in the draft dialog chooses Repository template,
Commits and changes (`useTemplate: false`) or Empty (no model call).

## Failure semantics

A model that is not configured, a failed request or an unusable answer is reported with a
plain-English message and creates nothing. Git failures include Git's message. Instruction texts,
diffs and generated text are never logged.

## Verification

`packages/services/test/gitInstructions.test.ts`: user and project sources, untrusted and
not-local projects ignored, symlinks ignored, the size cap, the contributor text, commit prompts
with and without instructions and the relaxed check, and pull request drafts from a real temporary
repository (base resolution, unknown base refused, no-changes refused, commit and diff collection,
truncation notice, data framing, title parsing). `packages/shared` schema tolerance is covered in
the same file.
