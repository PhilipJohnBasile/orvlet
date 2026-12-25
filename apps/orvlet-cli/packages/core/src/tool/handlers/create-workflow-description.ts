// Composed at module load from the dynamic-workflow facade so the model always
// sees the current API surface.

import { FACADE_DTS } from "@orvlet/dynamic-workflow";
import { SAVED_WORKFLOW_PROJECT_DIR, WORKFLOW_DRAFTS_DIR } from "@orvlet/contracts";

const INTRO = [
  "Create and run a dynamic workflow: a TypeScript script, written against the facade below, that orchestrates multiple model-driven subagents with plain control flow (loops, conditionals, fan-out) and typed intermediate results.",
  "The script is typechecked first; on a clean compile the user is asked to confirm, then the run starts in the background — you will be notified with the workflow's final result (the script's top-level return value) when it settles. Compilation errors come back as diagnostics: fix the script and call the tool again.",
].join(" ");

/**
 * Three sources, written in WHEN_TO_USE before, because "be first to see if it's already been done" is the model's state just before writing the first line of the script
 * The judgment to be made — placed after it, writing has already begun.
 *
 * Two words "circle" followed by: by default the model will change the
 * The whole script gets rewritten, and that is exactly the three costs
 * this feature is meant to eliminate — a 20k-token round trip (there is
 * a provider that bills
 * for the above), the script lost to compaction, and re-creating the whole section just to change one line.
 */
const SOURCES = [
  "Three ways to give the workflow to run — pass exactly one:",
  "- `script`: a one-off workflow you write inline, for this situation.",
  `- \`saved\`: a workflow already saved in this project (\`${SAVED_WORKFLOW_PROJECT_DIR}/\`), by name — \`saved: { name: "pr-review", args: { pr: "123" } }\`.`,
  `- \`path\`: a script file on disk, relative to the working directory or absolute — normally the file a previous result named. Pass \`args\` alongside it when the file declares them in a \`/* orvlet-workflow\` block.`,
  "",
  `An inline \`script\` is saved to a file under \`${WORKFLOW_DRAFTS_DIR}/\` and the result names it, whether the script compiled or not.`,
  "After that, edit that file and resubmit with `path` instead of pasting the script again: a resubmitted 20k-token script is slow and some providers stall on it, while an edit is one small tool call.",
  "Before writing a workflow from scratch, consider ListSavedWorkflows: if the project already saved one that fits, running it beats rebuilding it — it is the version the user reviewed and kept. Saved workflows declare their own arguments; pass them in `saved.args` and they are validated against the declaration (unknown keys, missing required values and wrong types are rejected) before anything runs.",
  "Either way the user confirms the run, and the confirmation shows them the actual script that will execute.",
  // Modified routing guidelines. In one word, placed after the source:
  // Here the model already knows what to run; what remains is the "this
  // time is not changing the last time" part — and that is another tool.
  "This tool starts a NEW workflow. To change a run that already exists — fix an errored one, extend a completed one, or repair one that is still running and visibly going wrong — do not call CreateWorkflow again: call AmendWorkflow with the run's ID and the revised script. It stops a running predecessor for you, re-uses every finished result you left untouched at no token cost, and starts without another confirmation when the run is this session's own.",
].join("\n");

/**
 * A workflow can only be opened via `/workflow` or by an explicit request; the model cannot decide to open one on its own.
 * Listing "multiple agents" + "control flow" as an applicable scenario
 * is equally out of the question — that is the same as giving the model
 * a selectable entrance:
 * a single setup request could turn into one that confirms and runs for a long time, without the user saying the word "run".
 */
const WHEN_TO_USE = [
  "When to use:",
  '- The user explicitly asks for a workflow — "use a workflow", "with a workflow", "Use of workflow", "with workflow", or any phrasing that names workflow/Workflow as the means: this tool is mandatory. Do not substitute the Agent/Task subagent tools, do not do the work inline yourself, and do not judge the task too small for a workflow — the user chose the tool, and that choice is theirs. Size only decides how many subagents the script gets, never whether it is written.',
  "- Without such an explicit request, do not start a workflow: delegate with the Agent tool or do the work yourself, even for multi-step or multi-subagent tasks.",
].join("\n");

const RULES = [
  "Authoring rules:",
  "- Plain TypeScript. Define result types with a plain `interface Foo { ... }` or `type Foo = ...` and pass them as `ask<T>` type arguments.",
  "- Compiled under `strict` (with `noUncheckedIndexedAccess` off): indexing an array or record (`items[i]`) needs no guard. `.find()`, `.match()`, `Map.get()` and optional properties still yield `T | undefined` / `null` and must be guarded before use.",
  "- Never use the `declare` modifier (`declare interface`, `declare const`, ...): the script is compiled inside a function body, where ambient declarations are illegal. (The facade block above uses `declare` because it is the host's ambient API description — do not imitate it; your script defines plain interfaces.)",
  "- No `export` statements either — the workflow's output is its final `return`.",
  "- Top-level `await` and a final `return <value>` are allowed; the returned value is exactly what you receive in the completion notification.",
  "- No `import` statements.",
  "- No Node/web APIs: `process`, `fetch`, `fs` do not exist and fail typechecking.",
  "- `world.run` executes a real command. Its first argument must be a compile-time string literal — the script's command set is shown to the user at confirmation — so interpolate runtime values into the args array, never into the command name. A nonzero exit code comes back as a value (`{ exitCode, stdout, stderr }`), not an exception: branch on `exitCode` for gate checks. Default timeout 300s; override per call with `timeoutMs` (no cap). Spawn failures and timeouts reject; stdout/stderr over 256KB each reject like any other over-cap world read.",
  // Strength of the gate: snapshots on the real disk are almost all in the verification phase,
  // But the gate is often weaker than the task — the repository has unit
  // tests and e2e; only two layers get tested, and then e2e is written
  // into notCovered. The tool only describes
  // To put the rule in one word: the reason, and the technique for writing the two gate layers.
  "- Choose the gate from the repository, not from habit: before writing a `world.run` check, find the checks the project already defines (package.json scripts, a Makefile, CI, the README's verify command) and let the strongest one the request implies decide the exit. A fast unit suite may drive a loop's rounds, but the integration suite, end-to-end suite or bench that actually decides the request runs at least once before the final `return`, with the `timeoutMs` it needs. A check that exists and was skipped is not `notCovered`; it is unverified work, and the report must say so.",
  // Verification and cost are proportional + the next step requires all results to join: tests on the real disk take an overlapping form, hence Promise.all between stages. The reason for each word, the reason for the technique.
  "- Verify in proportion to what a wrong claim costs: findings the user will act on as fact get an independent confirmer or a deciding `world.run`; a `world.run` that already decided needs no confirmer on top; creative or subjective output gets at most one independent read; a suite the script runs as a gate is run once, by the script — say so in the asks so subagents do not each run it again.",
  "- Join with `Promise.all` only where the next step needs every item. When two stages map one to one (a reviewer per file, a confirmer per finding), chain them per item inside the fan-out callback and join once at the end, so confirmation starts as each result lands instead of after the slowest item.",
  "- Test fixed logic (parsers, glob patterns, gate predicates) with the `EvalWorkflowSnippet` tool before submitting: it runs a snippet against the same compiler and world-read path, and a passing snippet pastes into the workflow verbatim.",
  "- The workflow's final `return` is the report the main agent hands back. Return a report shape — a conclusion, findings with their evidence and whether each was confirmed, what was verified and how, what was not covered — rather than a bare array. The dynamic-workflows skill carries the interface to copy.",
  '- Publish what the user should see with `artifact.*`: a file a subagent wrote (`await artifact.file("book", "out/book.pdf", {title, primary: true})`, workspace-relative, copied at publish time, same id again = new version), a markdown you composed, or a dashboard declared once at the top (`artifact.chart("perf", {x, y})`) and fed by `report(item, "perf")`. When a run publishes more than one, mark the deliverable `primary: true` (one id per run) so the card and the run pane lead with it. Ids and the report tag are compile-time literals. Publishing rejects catchably when the file is missing or too large — that is the moment to hand the gap back to a subagent.',
  "- The final `return` stays the model-facing result; artifacts are the user-facing deliverable. Never put the same content in both.",
  "- Model-side errors never reach the script. Rate limits, concurrency limits, overload, network errors, timeouts and unknown provider errors are retried by the runtime without limit while it adapts the fan-out to what the provider accepts; a deterministic one (expired sign-in, model not in the plan, quota cap, invalid request) stops the whole run as `stopped` so the user can fix the cause and resume it — the script is never told. So do not write retry loops or `try`/`catch` for provider errors. Reserve `try`/`catch` and retry loops for logic failures — a subagent result that failed validation, a gate that did not pass, a world read over its cap, an artifact publish whose source file is missing, or a `ContextLimit` (the ask was too large for the model's context even after compaction: split the work or send less).",
  // As with the previous source: combination is what makes it work, not a model adjustment button. The full word for `max_concurrency`
  // Field description (contracts/tools/create-workflow.ts); just put a cross-reference here, so that the model does not put it
  // when it becomes a limitation of the provider flow — which is exactly
  // what I said to do when running.
  "- How many subagents work at once is the runtime's decision, not the script's. Do not design around it, and set the `max_concurrency` field only when the user asks to limit parallelism — never in response to provider errors.",
  // Same family as the previous one: the "run"-type button should not be touched by default. The only thing to say here is "what changes is the sub-agent, not you".
  // — When the model reads "Run in" X, that is the easiest time to treat
  // itself as the model being changed, and then tell the user a false
  // current model.
  "- The workflow's subagents run on the session model unless the `subagent_model` field says otherwise. Set it only when the user asks for the subagents to run on a specific model; you (the main agent) stay on the session model either way. ListModels lists what this host has configured.",
  "- On diagnostics, edit the file the result names and call the tool again with `path`; never paste the script a second time.",
].join("\n");

const PHASES = [
  "Follow the phase() contract in the facade above for every phase.",
  'Name example: "Check that the tests still pass", not "Gate: test verification".',
  "Reuse a phase name in a retry loop to keep two phases instead of a phase per round.",
].join("\n");

/**
 * The naming rule for sub-agent names. The refined graph (the model's lateral call after renaming) has been withdrawn; the name on the diagram keeps only the original word from the script,
 * readable at a glance when writing a script — this is the rule, this
 * is the rule for `agent("…")`.
 */
const NAMES = [
  "Subagent names:",
  '- The confirmation graph draws one card per subagent, and the card text is the name you pass to `agent("...")`. Write it for the user, in the language the user is speaking in this session: a short concrete phrase saying what that subagent does in this script ("Code Judge", "Benchmark runner") — the way a colleague would refer to that role. A variable-style token or a number ("w1", "planner_2", "The Node 3", "The Child Agent A") says nothing to the user.',
  "- A name is also an identity: it must be unique within the run, and a revised re-run matches its cached results by it. Keep names stable across revisions of the same script, and give duplicates in a loop their own computed names (see the facade).",
].join("\n");

export const CREATE_WORKFLOW_TOOL_DESCRIPTION = [
  INTRO,
  "",
  SOURCES,
  "",
  WHEN_TO_USE,
  "",
  "The script is checked against these facade declarations:",
  "```ts",
  FACADE_DTS.trim(),
  "```",
  "",
  RULES,
  "",
  PHASES,
  "",
  NAMES,
].join("\n");
