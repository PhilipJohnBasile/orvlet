# Recipes

## Goal

A recipe is a reusable task template: a prompt with typed `{{parameters}}`, optional model and mode
settings, an optional **success check** that the Host runs after the agent finishes, and an optional
schedule hint for Automations. Recipes are plain YAML files that can be checked into a project or
kept in the user's home folder. Nothing in a recipe runs until the user starts it and has seen what
will run.

This is a local feature: no account, no hosted catalog and no network access beyond the user's own
model provider and the user's own check command.

## Files

- Project recipes: `<project root>/.orvlet/recipes/*.yaml` (or `.yml`), not recursive.
- User recipes: `~/.orvlet/recipes/*.yaml` (or `.yml`), on the machine of the local Host.
- The file name without extension is the recipe's **name**: `[a-z0-9][a-z0-9_-]{0,63}`. Files with
  other names are listed as invalid with that reason. A recipe id is `<scope>:<name>`
  (`project:fix-tests`, `user:weekly-report`); a project and a user recipe may share a name.
- At most 200 files per folder are read; a file larger than 64 KiB is invalid. Reading is
  asynchronous and never follows the folder outside its root.

```yaml
version: 1                       # required, must be 1
title: Add unit tests            # required, at most 120 characters
description: Write tests for one module and make them pass.   # optional, at most 1,000
instructions: |                  # optional context placed before the prompt
  Follow the conventions in CONTRIBUTING.md.
prompt: |                        # required
  Write unit tests for {{module}} that cover {{focus}}.
parameters:                      # optional, at most 20
  - key: module                  # [a-z][a-z0-9_]{0,39}, unique
    type: string                 # string | text | number | boolean | select
    description: Path of the module to test
    required: true               # default false
  - key: focus
    type: select
    options: [edge cases, error handling]   # select only: 1-50 unique strings
    default: edge cases
settings:                        # optional
  model: ollama/qwen3:8b         # "<provider id>/<model id>"; the part before the first "/" is the provider
  reasoning: low                 # optional reasoning level, sent with the model
  mode: plan                     # build | plan
successCheck:                    # optional
  command: pnpm test             # shell command, at most 2,000 characters, no {{parameters}}
  maxRetries: 2                  # 0-3, default 0
  timeoutSeconds: 300            # 10-1800, default 300
schedule:                        # optional hint for "Schedule…"
  cron: "0 9 * * 1"              # 5-field cron, local time
extensions:                      # optional, 1-10 MCP servers started for this run
  - name: docs                   # [A-Za-z0-9_-]{1,64}, unique ignoring case
    command: node                # a command server: command, args, env (names → values)
    args: [docs-server.mjs]
    env: { DOCS_ROOT: ./docs }
  - name: search
    url: https://mcp.example.com/mcp   # a URL server (http or https), transport http (default) or sse
    transport: sse
tools: [Read, Grep, mcp__docs__search]   # optional: the only tools the run may use
subRecipes:                      # optional: other recipes run after this one
  mode: sequential               # sequential (default) or parallel
  recipes:                       # 1-10, each "project:<name>" or "user:<name>", unique
    - recipe: project:release-notes
      values: { version: "2.1" }
```

Validation (`@orvlet/shared/recipes`, `parseRecipeText`) is strict: unknown keys, wrong types and
out-of-range values are errors, each reported with its path (for example
`parameters[1].default: must be one of the options`). A file with errors is listed with every issue
and cannot be started. Further rules:

- `{{ key }}` (spaces allowed) in `instructions` or `prompt` must name a declared parameter; an
  undeclared placeholder is an error. A declared parameter that is never used is allowed.
- A `default` must match the parameter's type (a number for `number`, `true`/`false` for
  `boolean`, one of `options` for `select`). `options` is allowed only for `select`.
- `successCheck.command` may not contain `{{`: parameter values are never substituted into a shell
  command.
- `settings.mode` accepts only `build` and `plan`. A recipe never asks for a mode that approves more
  than the default; a stored checked-in file therefore cannot turn on automatic approval.
- Prompt size is not a recipe setting: it belongs to the model (`specs/provider-neutral-models.md`)
  and the runtime has no per-task override. A recipe that should use a compact prompt names a model
  whose Prompt size is Compact.
- Extensions carry no headers, and no field of an extension may contain `{{`: parameter values are
  never substituted into a command, argument, environment value or URL. A URL must be http or https.
  Never put secrets in a recipe; a server that needs a key reads it from the user's own environment
  or MCP settings.
- An extension may not set variables that change how a program loads code or finds executables —
  the same list as extension links (`@orvlet/shared/server-env-policy`: `PATH`, `HOME`, `SHELL`,
  `NODE_OPTIONS`, `NODE_PATH`, `PYTHONPATH`, `PYTHONHOME`, `PERL5OPT`, `RUBYOPT`,
  `JAVA_TOOL_OPTIONS`, `GIT_SSH_COMMAND`, `GIT_EXTERNAL_DIFF`, editors and pagers, package-index and
  certificate overrides such as `PIP_INDEX_URL`, `UV_INDEX_URL` and `NODE_EXTRA_CA_CERTS`, … and every
  `DYLD_*`, `LD_*`, `NPM_CONFIG_*`, `GIT_CONFIG_*`, `ORVLET_*` and `*_ASKPASS`), whatever the recipe's source (project or user file, `orvlet://recipe` link, Save as
  recipe). Control characters and text-direction or invisible formatting characters are refused
  in an extension's name, command, arguments, environment values and URL.
- The dialog and the link sheet show each extension as `name: command ["arg", "arg"] env:
  KEY=value, …` (`describeRecipeExtension`): arguments as a quoted list, every environment value,
  except that a value whose name looks secret (password, token, API key, secret, credential,
  auth…) is shown as `•••• (N characters, hidden because the name looks like a secret)`, and any
  such character still reaching the display is shown escaped as `\u{XXXX}`.

## Extensions, tools and sub-recipes

- **Extensions** are MCP servers the run's task is created with (`createTask({ extraMcpServers })`,
  sent to the agent as additional servers). They are added after the task's own servers: a server
  the user already has with the same name wins. They exist for that task only; Settings are
  unchanged. Their tools ask for approval like any MCP tool. A **project** recipe with extensions
  runs only in a trusted folder ("Trust this folder before running project:<name>: it starts MCP
  servers."), because the command comes from the repository; the dialog shows each server's exact
  command, arguments and environment names, or URL and transport, before Start. The run snapshot
  lists the extension names.
- **Tools** narrow the task to the listed tools; nothing is approved automatically and a recipe can
  never widen what the mode allows. A list that allows `Read` also gets `ReadToolOutput`, Read's
  read-only companion that returns only this session's saved large tool outputs by hash
  (specs/local-model-agent-aids.md, "Exact original by hash").
- **Kept with the task.** The Host sends the tool list and servers as `recipeLimits` on the
  session's create. The agent writes them to `<cli storage>/session-recipe-limits/<id>.json` before
  the runtime starts and applies them at every later start of the session (cold resume after a
  restart, a rebuilt v4 runtime, a fork, which copies them): the tool list narrows any list the
  caller sends, and the recipe's servers come before other added servers. A snapshot that exists
  but cannot be read refuses the start. `recipeLimits` is never a compatibility field the Host
  drops for an older agent: such an agent rejects the create and the run fails, instead of running
  without the limit.
- **Sub-recipes** run after this recipe's run ends with `passed` or `completed`, each as its own
  recipe run with its own task, check and extensions: `sequential` starts the next one after the
  previous one passed or completed (a failed or stopped one skips the rest), `parallel` starts them
  all at once. A parent that fails, is stopped or whose check fails skips them all. The parent's
  snapshot follows them in `subRuns` (`pending`, the child's status, or `skipped`), and each child
  has `parentRunId`. Only one level: a sub-recipe with sub-recipes is refused. Each sub-recipe must
  exist and be valid when the parent starts; the dialog shows each one (title, check command,
  servers) and sends the SHA-256 of each file with Start (`subRecipeHashes`); a sub-recipe whose file
  changed since is refused, at Start and again when its turn comes. Trust and sandbox rules apply to
  each sub-recipe as to a recipe started by hand. `values` fill the sub-recipe's parameters.
- A recipe with extensions, tools or sub-recipes cannot be scheduled: an automation sends only the
  prompt ("Recipes with extensions, tools or sub-recipes cannot be scheduled yet. Start them
  instead."), and the dialog hides **Schedule…** for it.
- `orvlet://recipe` links (`specs/orvlet-links.md`) show extensions (exact command or URL), tools and
  sub-recipes in the confirmation sheet before a recipe is saved.

## Parameters and rendering

`renderRecipePrompt(recipe, values)` validates the values and returns the first message:
`instructions` (when present), a blank line, then `prompt`, with every placeholder replaced by its
value. Values are checked by type: `string` is one line of at most 2,000 characters, `text` at most
20,000 characters, `number` a finite decimal number, `boolean` `true` or `false`, `select` one of
the options. A required parameter without a value and without a default is an error
(`module: a value is required`). Optional parameters without a value render as an empty string.
Replacement is a single pass, so a value that itself contains `{{x}}` is inserted literally.

## Ownership

- **Local Host** owns reading, validating and writing recipe files, starting recipe runs and the
  success-check loop: `IRecipeService` on the `recipes` RPC channel
  (`packages/services/src/recipes`). All I/O is asynchronous.
- **UI** (`packages/ui/src/recipes`) reads recipes and run snapshots through
  `IServiceAccessor.recipeService` and sends commands; it keeps no second copy of run state beyond a
  projection of the Host's snapshots and events.
- **Main** owns nothing here.
- **Remote workspaces.** This version supports local projects only. The Local Host rejects a remote
  workspace identity (`isRemoteWorkspaceIdentity`, `remote:` prefix); the UI hides recipe entries
  for remote projects. User recipes are the local Host's files and are never applied to a remote
  project.
- **Workspace identity** is `workspaceIdentity?.trim() || workspacePath` in run snapshots and
  events.

```ts
interface IRecipeService {
  listRecipes(ref): Promise<RecipeListing>;                 // project + user, with issues
  saveRecipe(request): Promise<RecipeSummary>;               // never overwrites unless asked
  draftFromTask(request): Promise<RecipeDraft>;               // first prompt + model of a task
  describeCheckSandbox(ref): Promise<{ ok, label } | { ok: false, reason }>;
  startRun(request): Promise<RecipeRunSnapshot>;
  scheduleRecipe(request): Promise<{ automationId: string }>;
  listRuns(ref?): Promise<RecipeRunSnapshot[]>;
  stopWatching(request): Promise<RecipeRunSnapshot | null>;
  onDidChangeRun: Event<RecipeRunSnapshot>;
}
```

## Starting a recipe

Entry points: **New task from recipe…** in the new-task menu of a project (the arrow next to the
new-task button in the sidebar) and in the command palette (for the active project). The dialog
lists project and user recipes (invalid ones with their issues), then shows a form for the chosen
recipe: one field per parameter (text field, multi-line field, number field, switch or select), the
rendered first message as a live preview, the model and mode that will be used, and, when the recipe
has a success check, the exact command, the retry limit and the sandbox it runs in.

**Start** calls `startRun({ workspacePath, workspaceIdentity, recipeId, contentHash, values })`:

1. The Host re-reads the file. If its SHA-256 differs from the `contentHash` the dialog showed, the
   run is refused ("This recipe changed since you opened it. Review it again."), so a command the
   user did not see never runs.
2. The Host validates the values and renders the prompt. For a project recipe with a success check
   the project folder must be trusted (`specs/tool-approvals.md`, "Folder trust"); otherwise the
   run is refused with "Trust this folder before running its recipe checks." A recipe with a check
   is also refused when the check could not run in a sandbox on this system (the dialog shows the
   reason and disables Start), so a run never ends up unable to check.
3. It creates a task (`IOrvletTaskService.createTask` with the model and mode), subscribes to the
   task's terminal outcome, and sends the first message (`sendPrompt`, trace id
   `recipe:<runId>:0`). The dialog closes and the task opens.

The model is `settings.model` when present, otherwise the project's preferred model. A recipe
model without `reasoning` gets the reasoning level a new selection of that model gets (the same
completion the composer uses), or the preferred selection's level when it is the same model. A model
that is not in the provider list or whose level is not supported is refused with its reason and the
supported levels, shown in the dialog. The task is created with deferred persistence, as for
automations, so the first message's admission stores the task.

## Success check

When the agent's turn ends successfully and the recipe has a success check, the Host runs the
command:

- in the project root, with `$SHELL -c` (`/bin/sh` when `SHELL` is not absolute), stdin closed, in
  its own process group, with the Host's runtime environment plus `ORVLET_RECIPE_CHECK=1` and
  `ORVLET_COMMAND_SANDBOX=<mode>`;
- **inside the command sandbox** (`specs/command-sandbox.md`), prepared by the same
  `prepareSandboxedSpawn` the agent's Bash tool uses (`@orvlet/shared/command-sandbox-spawn`). The
  mode is the project's sandboxed mode and network setting when the project has one (Read only or
  Workspace write); otherwise, including Full access, the check runs in **Workspace write with
  network off**. A check is never run unconfined: when the platform cannot enforce a sandbox
  (Windows, Linux without `bwrap`) or the sandbox settings file is invalid, the check does not run
  and the run ends as `check-unavailable` with the reason;
- with its timeout (`timeoutSeconds`); on timeout the process tree is terminated (SIGTERM, SIGKILL
  after 3 s) and the check counts as failed with "timed out".

Output (stdout and stderr interleaved) is kept up to 1 MiB; only the last 4,000 characters are sent
to the agent. Output is not written to Orvlet logs.

- Exit code 0 → the run is `passed`.
- Otherwise, while fewer than `maxRetries` follow-ups were sent, the Host sends a follow-up message
  to the same task (trace id `recipe:<runId>:<n>`):

  ```text
  The success check failed (retry 1 of 2).
  Command: pnpm test
  Exit code: 1
  Last output:
  <last 4,000 characters>
  Fix the cause so the check passes. The check runs again when you finish.
  ```

  and the check runs again after that turn. The Host never retries more than `maxRetries` (capped
  at 3) times.
- When retries are exhausted the run is `check-failed`.

The loop stops, without running the check, when the turn fails (`agent-failed`), when the user
stops the turn (`stopped`), when the user presses **Stop watching** (`stopped`), or when the Host
shuts down (runs are in memory only; after a restart a task keeps its messages but no check runs).
A message the user sends to the task while a check is pending does not start another check; only
turns started by the run are followed. A turn is correlated by input id: the run watches the
task's turn starts (`task_run_started` with its `inputId`) and attributes a terminal outcome to the
most recently started turn, so a user's turn that is still running when a follow-up is sent (and
ends after it) never counts as the follow-up. Without observed turn starts, the outcome's own input
id must equal the run's current input id (`recipe:<runId>:<n>`).

Run snapshot: `{ runId, recipeId, recipeTitle, taskId, workspaceKey, workspacePath,
workspaceIdentity?, status (running | checking | retrying | passed | check-failed |
check-unavailable | agent-failed | stopped | completed), retriesUsed, maxRetries, check?: {
command, sandbox: "<mode> · network <on|off>", lastExitCode?, lastOutputTail?, timedOut? },
error?, startedAt, updatedAt }`. `completed` means the turn finished and the recipe has no check.
The 50 most recent finished runs are kept in memory.

The open task shows a compact status line for its recipe run ("Recipe check: running pnpm test…",
"Recipe check passed", "Recipe check failed after 2 retries" with the exit code and a **Show
output** toggle, "Recipe check could not run: …"), with **Stop watching** while it is active. Each
transition to a final state is also a toast while the task is open.

## Save as recipe

**Save as recipe…** in a task's menu (sidebar row menu and the task header menu), available when the
task is not running. The Host's `draftFromTask` reads the task's first user message and its model
(`readSession` for the existing runtime, else the task snapshot) and returns
`{ title, prompt, model? }`. The dialog is prefilled with them: file name (a slug of the title),
location (This project / Your recipes), title, description, prompt, the model (optional), a success
check command and retry limit (optional). Placeholders typed into the prompt become parameters
(`string`, required) shown in a small list where their type, requirement and default can be changed.
The dialog validates with the same parser before saving and shows every issue inline.

`saveRecipe` writes `<folder>/<name>.yaml` atomically (creating the folder), refuses an existing
file ("A recipe named … already exists.") unless `overwrite` is set, and re-validates the text it
writes. For a project recipe the file is inside the project and may be committed by the user.

## Share as a link

**Copy link** in the recipe dialog copies `orvlet://recipe?config=…&name=…`; opening such a link
shows the whole recipe in a confirmation sheet and saves it only on **Save recipe**, never
overwriting an existing recipe and never starting it (`specs/orvlet-links.md`).

## Schedule

A recipe dialog also offers **Schedule…** when the current values render: it takes a cron
expression (prefilled from `schedule.cron`) and creates an ordinary automation through the existing
automation service (`createAutomation` with the rendered prompt, model and mode, title
`Recipe: <title>`). The automation is then managed in Settings → Automations like any other.
Scheduled runs send the prompt only; **the success check runs only for runs started from the
recipe dialog**, and the dialog says so.

## Failure semantics

Errors are plain English and name the file and field. A missing recipes folder is an empty list,
not an error. Every Host command either succeeds or throws a message the dialog shows; a failure
while the loop runs (the check cannot start, the follow-up cannot be sent) ends the run with that
error and a toast. Nothing retries silently.

When the task was created but its first message could not be sent, the run ends `agent-failed`
and the Host removes that task from the task list (`deleteTask`: the task is hidden, the agent's
session is kept, so nothing the user wrote is deleted). The dialog stays open with the values and
shows "The message could not be sent: <reason>. The empty task was removed; press Start to try
again." A task whose first message was sent is never removed by a later failure.

## Verification

- `packages/services/test/recipeExtensions.test.ts`: extension, tool and sub-recipe validation; the
  run's task created with the servers and tool list; trust required for a project recipe with
  servers; sequential and parallel sub-recipes, skipped after a failed parent; changed, missing and
  nested sub-recipes refused; no scheduling. `packages/services/test/nestedTasks.test.ts`: the task
  adapter sends them as `recipeLimits`. `apps/orvlet-cli/packages/bootstrap/test/recipe-limits-resume.test.ts`:
  the real protocol agent keeps the tool limit after a restart (a second agent on the same home),
  narrows a caller's list, and refuses an unreadable snapshot. `tests/recipe-server-env.test.ts`:
  forbidden variables refused in files and links, values shown (secret-looking masked), quoted
  arguments, control and text-direction characters refused and escaped.
- `packages/services/test/recipes.test.ts` (run with `tsx --test`): parsing (valid, YAML syntax
  error, unknown key, undeclared placeholder, bad default, select without options, placeholder in
  the check command, retry cap, mode), value validation and rendering, file listing and name rules,
  save/overwrite refusal, the success-check loop with a fake task port and check runner (fail then
  pass, retry cap, no retries by default, agent failure, interruption, Stop watching, a turn the run
  did not start, check unavailable, a first message that cannot be sent removes the empty task while a
  failed follow-up never does), the sandbox policy choice, and on macOS a real
  `sandbox-exec` check (exit code and output, a write outside the project denied, timeout, and a
  running check ended by the parent-death watchdog when its Host is killed, `specs/process-lifecycle.md`).
- Real desktop run with an isolated profile and a local model: a recipe with a parameter and a
  success check that fails once and then passes; Save as recipe from a finished task.
