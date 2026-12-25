# Starting a new project: an inferred interview into a goal document (row 2098)

In an empty folder, a user with a raw idea gets a short interview that turns it into one living document,
`goal-and-requirements.md`, instead of a blank chat. The agent infers each section and the user confirms or
corrects it; nothing is invented for the user to discover later. The skill text is adapted from JetBrains
ThinkRail (Apache-2.0, `third-party/copied-components.json`); it is bundled with the Orvlet Guide plugin and
reached through the `choosing-a-workflow` router of the design gate (`specs/design-gate.md`). Local only.
The `setting-up-a-project` dispatcher also routes an empty repository here. It must load this skill
instead of running a separate abbreviated interview, so both entry points share the same save order.

## What the agent does (skill `starting-a-new-project`)

- **Infer, then confirm.** It proposes a concrete draft of each section and lets the user correct it; it never
  re-asks what the request already said. Questions are `AskUserQuestion` rounds (`asking-user-questions`).
- **Sections of the goal document**: Overview, Problem, then Capabilities (only what makes the first build
  useful) and Non-Goals (only what is excluded by decision), with a PRD shape for a public product (target
  users, jobs to be done, a key user story, measurable goals, success conditions, technology) and a short
  personal-spec shape for a personal tool. The interview scales with the idea: a one-line idea gets a few lines,
  a brief with named competitors and several user types gets the full document.
- **Saved incrementally**: the file is created as soon as the first section is settled (`SpecCreate`,
  `type: goal-and-requirements`, `status: draft`) and every confirmed section is added in order, so an
  interview the user stops leaves a usable draft; the status becomes `active` (`SpecEditFrontmatter`) only after
  the user approves the reviewed draft.
- **A pre-filled brief** is parsed and its sections treated as confirmed; a version or roadmap split becomes
  Capabilities and Non-Goals and the rest goes back to the user unsaved.
- **Closest existing projects** (always offered, never forced): `WebSearch` and `WebFetch` find similar
  open-source projects or products and the agent offers to add an **Alternatives Considered** section
  (name, one-line gap, URL). Nothing is searched without the user's say-so on a pre-filled brief.
- A declined question is not a blocker: the draft continues on the best assumption, marked unconfirmed.

## The bar for what is saved (skill `writing-specs`)

Short, honest and on rails: only settled content, anything inferred marked unconfirmed in place, no placeholder
sections, new specs stay `draft` until the user reviews them, no versions or phases in the goal document,
rationale lives in specs and not in code comments.

## Save and review contract (row 2098 repair)

The bundled skill owns interview instructions; the existing session owns answers and tool ordering,
and the existing spec/file tools own persistence. No parallel interview state or runtime edit gate is
introduced. Each answer precedes its section save, and that save precedes the next question round.
Even a light personal document includes Overview, Problem, Users, Capabilities and confirmed Non-Goals;
depth changes their length, not those core subjects. Already answered subjects are saved, not omitted.

`SpecCreate` takes `file_path`, not `path`. After successful creation, `Write` keeps the generated
frontmatter (`id`, `type`, `title`, `status: draft`); subsequent `Edit` calls retain it too. A failed
create, including an existing file or duplicate ID, must not fall through to `Write`: read the existing
document, preserve user content, and resolve the conflict with the user. A refused/failed save is
reported as unsaved. Resume reads the existing draft before proposing additions. Final activation uses
`SpecEditFrontmatter` with `file_path` and `set: { status: "active" }` only after review approval.
There is no migration or automatic rewriting of existing documents.

The real-model fixture must distinguish a catalog mention from an actual assistant Skill call. It
records answered interview rounds and successive on-disk drafts before final activation; a file alone,
a scaffold, or skill names in a system prompt cannot pass. Retain failed runs as failures. The fixture's
small personal idea does not by itself qualify depth scaling for a complex public product or successful
alternatives research.

## Runtime limits

The interview is instruction, like the other bundled workflow skills; it is not enforced by a runtime.
Prior real-model attempts observed partial behavior, not a completed routed interview. The router's
description makes an empty folder with a raw idea route here.

## Verification

Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2098/README.md`.
Failed real-model attempts are retained in `docs/parity-workstreams/receipts/row2098-20261112-coord/`
and `docs/parity-workstreams/receipts/row2098-20261113-r12/`. Catalog names and isolated file saves do
not establish the full criterion. The fixture records HTTP failures separately from model behavior:
its original 32K server rejected the measured 65K-token full-profile request before inference.
The fixture requires an explicit local `ORVLET_TEST_GGUF` and defaults to 98,304 server context tokens
(overridable with `ORVLET_TEST_CONTEXT_SIZE`); the checkpoint must actually support the request.
This test setting changes no production provider profile or managed-engine lifecycle.

## Explicit routing repair (2026-11-14)

The production design-gate prompt distinguishes the new-project interview from the existing-product
brainstorming workflow. When the official bundled interview skill is available, the router handoff
is an actual `Skill` call to `orvlet-guide:starting-a-new-project`, before drafting or writing.
`writing-specs` is a quality dependency, never a substitute for the interview. A missing or failed
workflow load is reported; it does not authorize an improvised one-shot spec. Look-alike skills do
not gain an official system rule. Existing gate-off and compact-profile behavior remains unchanged.

The router owns classification instructions; the context builder owns the availability-qualified
system rule; Skill continues to load exactly the requested skill through the existing port. Session
answers and approved file tools remain the only state and persistence owners. No new runtime state,
implicit skill execution, tool restriction lasting beyond a handoff, or data migration is added.

Project output paths are relative to the actual task workspace, never the skill installation directory
or an invented absolute project path. After `SpecCreate`, read the generated file before replacing its
body so Write's existing read-before-overwrite protection and generated frontmatter are respected.
The first inferred section requires confirmation or correction before a save; every later settled
section is saved before the next round, and final activation requires review of the complete draft.

Regression coverage exercises the actual context builder with official, missing and look-alike
interview skills and preserves gate-off/profile exclusions. Real-model acceptance still requires
observed dispatch, user answers, successive saved content and final review; prompt assertions alone
do not qualify model compliance.

The interview skill begins with an executable entry sequence: load the question-composition skill,
then issue the Overview inference as an `AskUserQuestion` call and wait for the answer before
drafting other sections. Loading the interview is not completion. A raw idea is not a pre-filled
brief. The quality-bar skill is loaded before the first save, not used to replace the first question.
For real-model correction coverage, a fixture user may send a concrete scope correction through
the ordinary composer while a question is pending; this supersedes that round by the existing
question contract. It must be recorded as a correction, not counted as a submitted question card,
and must appear in later saved content to qualify.

The native question card may submit a single selection immediately. Test automation records that
completion without clicking a stale Submit/Continue button. Native correction coverage uses the
question's own free-text input and validates delivery in the model-visible tool answer; queuing
a composer message is not evidence that the pending inference was corrected. Both native and ACP
panels expose the shared data-elicitation-dialog-card attribute.

The production AskUserQuestion description must allow workflow-required confirmation of inferred
requirements, scope and the final document even when a plausible default exists. A blanket
"only when blocked" rule conflicts with this workflow and must not suppress its confirmation
rounds. This does not authorize re-asking decisions the user already made. User-owned answers,
annotations and metadata remain in the schema for permission revalidation, but their descriptions
explicitly tell the model to omit them. No approval or answer-normalization behavior changes.

The compact advertised AskUserQuestion schema retains the runtime's question-count (1–4) and
option-count (2–4) constraints. Runtime rejection is still authoritative, but the model must receive
those bounds before it generates the call; the real flow otherwise repeatedly emitted one/five
options. This is a schema-description correction, not a relaxation of admission.

Correction acceptance requires the exact fixture correction in a model-visible tool response,
not only matching words in the saved document. The fixture clicks the native text field before
typing and verifies its value before submission, so lost focus fails before an empty answer can
be credited. Core subject headings accept ordinary typographic hyphens as well as ASCII hyphens.
A directed diagnostic may explicitly request the opening question to exercise correction delivery
when a real model skips interviewing. Label that prompt in the receipt; it cannot qualify natural
raw-idea routing, even if subsequent tool calls and document writes succeed.
After submitting a final question page, the fixture waits for that exact card instance to detach
before counting the round or answering another card; transport acknowledgement is asynchronous.
A still-visible card is not a new question. Timeout remains a harness failure, not a delivered answer.

## Runtime admission for an empty-folder idea (2026-11-14 continuation)

The CLI runtime owns a session-persisted project-interview admission guard, with one live turn lease. This supersedes the
advisory-only limits above for a clearly expressed request to build an app/product/project in
an empty workspace, with the default design gate, full prompt, and official bundled router,
interview and question skills available. Questions, checks, existing projects, custom prompts,
compact/minimal profiles, children, automation and a disabled gate retain ordinary behavior.
Ambiguous requests remain ordinary routing; a keyword alone never establishes an empty project.
The filesystem port establishes emptiness; a failed listing does not admit the guarded workflow.

Only the interactive task executor receives the guard; auxiliary memory/reviewer executors retain
their ordinary admission even when sharing the runtime object. The guard projects the next
available tool and validates calls at the common executor boundary,
including streamed calls, after ordinary input normalization and before effects. It never runs a
model-invented replacement call or fabricates a tool result. Router, interview and question-skill
loads must succeed in order. Each core section (Overview, Problem, Users, Capabilities, Non-Goals)
requires a concrete inferred question, its actual user answer, and a successful draft save before
the next question. The model supplies the content; runtime validation establishes structure and
order, not semantic correctness. First persistence uses SpecCreate, then Read and Write preserving
the generated identity/frontmatter. Later writes require the cumulative nonempty core sections,
valid draft frontmatter and the same target. No scaffold counts as a settled section. Typographic hyphens U+2010 through U+2015 in core
headings normalize to ASCII hyphen for section recognition (for example Non‑Goals); they do not
change the required subject or permit an omitted section. Saved bytes themselves are not normalized.

The final question presents the complete saved document for review. Only the exact affirmative
review choice returned by the question protocol permits SpecEditFrontmatter activation, and only
for the unchanged reviewed bytes. Corrections return to a draft write and a fresh review; blank,
skipped, denied or failed questions never count as approval. Every question offers an explicit
stop option; stopping keeps the saved draft and durable progress paused, without granting activation. The ordinary Stop action,
permissions, cancellation and budgets remain authoritative. No activation on prose, silence or
model-supplied answers is permitted. The guard serializes its admitted calls and checks turn identity
again at completion; stale/concurrent completions cannot advance it. It grants no tool permission.

The session is the durable owner, through the existing SessionStorePort session-entry journal;
Electron and the UI own no interview state. Each bound turn gets a fresh lease. Turn cleanup invalidates
that lease and its callbacks, but does not delete progress. Subsequent turns and process restarts load
validated progress before ordinary tool admission, even when a draft already exists or the next input
is only "continue". Entries bind the exact session, workspace identity (trimmed workspace ID or path),
directory and branch generation. Mismatch, corruption or storage failure fails closed. There is no
path-keyed global state, permission grant, schema migration, or CommandInbox ordering change.

Each stage transition is durably appended before another tool is admitted. Permission-approved file
calls first record an intent; after a crash, matching intended bytes can be reconciled as an observed
filesystem effect, never as a fabricated tool result. Unmatched external edits fail closed and are
not overwritten. Completed questions, exact corrections and successful source observations are
checkpointed. On a new turn/restart, an activation-ready draft requires fresh complete-byte review;
old approval is never inferred from file status, prose, or an old question. The handler's actual-byte
check remains authoritative. Successful activation is terminal only after its effect is observed.

An explicit Stop interview pauses progress. A later turn asks Resume interview / Keep paused; neither
choice is activation approval. Resume is a continuation choice, not a second document-review gate:
it may use a short question. The unchanged saved bytes are verified during restoration, and full-byte
review remains mandatory at the final Review stage. A paused turn offers no further effects and can end normally. Normal
Stop/cancellation also invalidates in-flight leases. Existing unrelated sessions retain ordinary
behavior. Legacy sessions with completed qualified interview and SpecCreate provenance but no checkpoint fail
closed with an explicit manual-review limitation. Automatic reconstruction of their confirmations is
unsupported. No other task's draft is adopted by path.

Projection text remains turn-local and is re-created after compaction, while the checkpoint is durable.
Failed persistence prevents further admission. One bounded model continuation remains; repeated early
completion reports incompletion without erasing the progress or changing the criterion.

Verification must exercise real executor admission (including bypass attempts and concurrency),
ordinary-workflow exclusions, user stop/denial/correction, incremental filesystem content and
review-bound activation. Real Electron/model evidence retains the original criterion, exact user
correction and actual model tool calls. Source tests alone cannot qualify the complete workflow.

## Depth and research continuation (row 2098)

The session-owned guard keeps the five core rounds and their incremental saves. Its current-stage
projection must preserve the bundled skill's depth guidance: for a public product with several roles
or named alternatives, infer a PRD within those subjects (jobs and scenario under Users, measurable
outcomes under Problem, success conditions and justified capabilities under Capabilities). Present
those inferences for confirmation before saving them; personal tools remain concise. Technology
and non-functional constraints are included only when supported by the request or confirmed answer.
Depth is model-written content, not a runtime claim of semantic completeness.

Research remains unavailable before the explicit Research alternatives answer. The fixture may
select that choice only in its explicitly enabled research scenario; record the selected choice,
actual successful web results, source URLs and saved comparison. Ordinary tool permissions still
apply. Tool discovery and failed requests are not successful research evidence.

The fixture waits for the final turn to settle before requesting normal quit and retains shutdown
logs and the actual exit outcome. Forced cleanup of its own process is reported separately and
cannot pass natural shutdown. No production quit guard is bypassed or changed.

If no search backend is configured or a search page yields no usable results, research may use the
ordinary WebFetch path on official candidate sites (including candidates already named by the user).
Do not repeat the same empty search page. Record retrieved excerpts and leave feature gaps unassessed; a tool invocation with no usable source content does not qualify the research.

The shortlist contains only candidates with an actually retrieved source URL. Omit candidates with
no usable source rather than inventing a name, feature set, or missing-feature claim. If too few
candidates can be verified, report the incomplete shortlist explicitly and retain the failed attempts.

A homepage fetch establishes only the returned candidate scope, not proof that features are absent.
The bounded evidence format below replaces the previous unverified-comparison disclaimer, which did
not prevent contradictions. Gap analysis remains an unqualified part of the full row criterion until
it has separately reviewed source support; this repair does not narrow or promote that criterion.

Depth selection for admitted turns uses explicit scope signals in the initial idea: `public product`
(or public app/application/tool) selects full guidance; `tiny`, `personal`, `for myself` or `for my
own use` selects light guidance. Ambiguous scope retains adaptive guidance. The existing guard owns
this persisted selection. An explicit public-product correction can increase depth; it never shrinks
during the interview. Light projection asks for a concise current subject and does not inject jobs, numeric
metrics or a user-story template unless the user requests them. The selection is included in the session checkpoint.

The raw-idea acceptance fixture never sends an automatic follow-up user turn to rescue an interview.
A transient renderer/HTTP idle gap is not turn completion: observe sustained idle before declaring
the fixture stopped. An incomplete interview fails rather than starting a new user turn that would
hide a failure of the original run. Only the runtime's bounded continuation remains in scope.

## Durable repair after independent review

The journal uses the existing appendSessionEntryOnce owner/branch checks, immutable revision IDs and
an assert-current callback immediately before storage commit. The executor retains normal permission
admission; a checkpoint cannot authorize a tool. Recovery is session-local and does not merge remote
workspaces sharing paths. Unavailable persistence cannot silently fall back to an ephemeral interview.

Research always retains an AskUserQuestion escape route, even if discovery/web tools are unavailable,
denied or failing. Header Research offers Continue without research, Keep researching, and Stop interview.
Only the exact returned Continue without research choice authorizes saving an honest skipped-research
section. Blank answers or annotations do not authorize skipping or research. Initial alternatives
consent still requires the exact Research alternatives choice; failed web calls never become evidence.

Free-form factual comparisons and missing-feature claims are no longer an admitted research format.
Alternatives Considered contains bounded candidate names and URLs plus short verbatim excerpts from
successful, nonempty extracted-page receipts from the existing WebFetch handler; names and excerpts
must occur in that page text. The side model summary is not source evidence. The successful call
result must match the receipt URL, final URL and HTTP status before its text enters the checkpoint. It ends
with Feature gaps: Not assessed. No extra gap column, unsupported prose or contradictory claim is
accepted merely because an unverified disclaimer is present. This establishes provenance to tool
page receipts, not an independent guarantee that a web page is truthful. A failed or
skipped research section claims no verified shortlist. A real successful research case must include
usable sources, not discovery, redirect responses, HTTP errors or empty-result text.

Every free-text correction and annotation returned by the question handler is retained verbatim in
User Corrections in the saved document and in the durable checkpoint. Subsequent writes must preserve
these exact user statements as JSON-quoted list entries in that section, even when the model paraphrases the main sections. Corrections can grow
depth but never serve as final approval; review with correction notes requires a revised save and a
fresh review. No semantic-test weakening or silent removal of older corrections is allowed.

Acceptance includes fail-before regressions for later-turn/restart bypass, stale completions, byte
mutation, write/checkpoint crash windows, missing/failing research tools, skip without explicit choice,
unsupported/source-contradicted claims, and dropped corrections. A deliberately interrupted/restarted
fixture may send an explicitly recorded continuation to test durable recovery; that is separate from
a raw-idea uninterrupted run and is never an automatic rescue of a failed acceptance run.

## Research completion requires an executable next action

The interview's filtered tool list is an admission boundary, not a request to execute a tool. With
an absent toolChoice, the provider defaults to auto and may end the turn with a prose shortlist.
A reminder alone repeats that auto-choice request and does not complete the workflow.

For a live, current-turn interview stage with admitted tools, the main agent request now uses the
existing ModelRequest.toolChoice = required contract. The session guard owns this request policy;
there is no separate workflow state, provider selection, permission grant, or new retry mechanism.
The existing provider adapter handles its supported native or bounded compatibility behavior. An
unrelated/auxiliary turn, paused interview or completed interview retains ordinary model choice.
No tool is required when the stage offers none. A stale lease cannot request this policy.

At research, the explicit next action is either Write of the complete current draft with validated
source evidence, or AskUserQuestion for the explicit Research escape choices. Prose is not a save,
a tool invocation, user consent or a completed shortlist. The projection supplies the current saved
draft, exact source evidence and both permitted next actions. Search and fetch calls still require
prior research consent and ordinary tool approval. Unavailable tools do not remove AskUserQuestion.
A user who chooses Continue without research gets the honest skipped-research section, followed by
full draft review; failure alone never chooses that option.

Required tool choice is not a factuality filter: a provider may still emit prose alongside a call,
or ignore the request. Existing bounded incompletion handling and source/byte validators remain.
Do not claim that unsupported assistant prose is prevented. Acceptance requires a real source-app
run through consent, actual fetches, validated saved evidence (feature gaps may be Not assessed),
full review and explicit activation, plus an explicit skip after failed/unavailable research.

A rejected draft Write must say that it saved no bytes. Invalid frontmatter diagnostics tell the
model to start raw content with `---` on the first line, with no heading, fence or display prefix,
and retain the generated identity and draft status. Rejection never advances to review. The
successful-research fixture chooses Keep researching when offered the escape; the denied-research
fixture deliberately chooses Continue without research. Neither choice is inferred from failure.

Source-excerpt instructions explicitly prohibit adding quotation marks or Markdown wrappers that
are absent from the extracted text. This is guidance for satisfying the existing exact-substring
validator, not relaxed validation or automatic rewriting of model output. When a research Write is
rejected, the validator names which candidate failed — listing the actual retrieved final URLs when
a Source URL was not fetched (for example after an HTTP redirect), or identifying whether the Name
or Evidence excerpt is absent from that retrieved page's text — while keeping exact URL and
substring enforcement unchanged. The research stage projection caps each retrieved page's inline
preview to 3,000 characters so multi-page research does not exhaust local context windows, while
the validator checks against the full 16,000-character stored receipt.

## Final-review repair: repeated pauses, all-stage corrections and check intent

The session-owned guard preserves the original resume destination when Stop is chosen on a restored
Resume card, or when an already paused interview is closed again. Resume/paused are navigation
states, never resume destinations. A subsequent unannotated Resume choice returns to the original
work stage; interrupted activation always returns to a new full review. The existing journal stores
this destination across turns and process restart. A previously corrupt resume/paused destination
fails closed with an explicit recovery error rather than silently inferring historical progress.

Every successful question result retains non-option free text and nonblank annotation notes before
processing any transition, including Alternatives, Research, Resume and Stop. Retain the original
text (including whitespace) in the checkpoint and require its exact JSON-quoted entry in User
Corrections on subsequent saves. Retention is not authorization: annotated research consent, skip,
resume or activation does not grant that action. Stop still pauses immediately, including with notes.
A later plain choice may authorize its own action but cannot discard the retained corrections.

Before a full review, unsaved retained corrections require an ordinary validated draft Write and a
fresh review. In particular, Skip research after an Alternatives correction and Resume to review
after an annotated Stop cannot bypass the save. Existing byte, permission, identity, branch, lease
and activation fences remain authoritative. No new persistence owner or checkpoint schema is added.

The word check in a product's purpose (for example, “I want to build an app to check plant watering”)
does not disqualify an otherwise admitted empty-folder raw idea. A leading maintenance request to
check an existing app/folder remains ordinary routing, even when it mentions a future build idea.
A check request before the creation-intent phrase is still leading intent when preceded by a greeting.
Explicit creation intent, empty-folder verification, profile/skill/gate requirements and other
maintenance/opt-out exclusions are retained. This is a bounded intent heuristic, not universal
natural-language classification.

Verification includes fail-before tests using the production admission and sequence path, actual
SQLite close/reopen for repeated Stop/Resume and all-stage corrections, refusal of later writes that
drop those corrections, and negative authorization tests. Real source-app/model evidence is reported
separately; synthetic checkpoints and tests never count as real user/model outcomes.

## Correction resolution and the writing-specs prerequisite

Retaining a correction in User Corrections is an audit trail, not proof that the product requirements
incorporate it. Before final Review, any interview with corrections must obtain a separate explicit
correction-resolution decision. The model first revises the affected core sections, removes or
rewrites conflicting exclusions, or states the unresolved conflict and proposed decision plainly.
The Corrections question must explain a proposed resolution before the entire exact saved draft, including
all retained original corrections. Options are Accept correction resolution, Revise draft, and Stop
interview. The question explains that acceptance confirms incorporation or the stated conflict
resolution. Mere presence of a quoted correction, a model claim of success, or ordinary final Review
is not this decision. Free text/notes are new corrections, never acceptance.

The existing guard owns this stage and persists the accepted draft hash in the existing journal.
Acceptance binds to the exact saved bytes; new corrections, revised bytes or a revised proposal
invalidate it. Final review and activation still require their independent exact-byte approval.
Resume/Stop and stale/branch/workspace fences remain. Old unfinished checkpoints without a resolution
hash require the new decision; completed sessions are not retroactively rewritten. The runtime
validates the explicit decision, complete byte presentation and ordering, not semantic truth of
arbitrary natural language. Users can reject a misleading proposal. Do not call string presence a
semantic enforcement mechanism. Real acceptance for the plant-care correction additionally inspects
Users, Capabilities and Non-Goals for shared care, last-waterer tracking and no unresolved exclusion.

The authoritative starting-a-new-project skill already requires Skill(orvlet-guide:writing-specs)
after the Overview answer and before the first save. Preserve that quality prerequisite: the guard
offers only that exact qualified Skill before SpecCreate, and advances only on its successful result.
The official skill must be available for admission. A durable writingSkillLoaded flag records the
actual invocation; failure or catalog presence does not satisfy it. For unfinished old checkpoints
without the flag, load the skill at the next save/research/review stage before further progress;
do not pretend it was invoked before a historical save. No new provider, permissions or schema
version is introduced; new fields have conservative defaults for existing checkpoints.

Recovery may validate already-written bytes matching a durable pending Write without claiming the
new skill prerequisite happened historically. It observes that completed write, keeps the skill flag
false, and requires the actual skill at the next save/research/review stage. It never admits a new
Write through this recovery-only path.

Correction-resolution validation checks nonempty proposal text before the exact draft, the Corrections
header and explicit options. It does not demand a literal heading or a memorized explanatory sentence:
a complete resolution question must reach the user even when the model paraphrases that explanation.
The model must explain the decision honestly; the runtime does not grade proposal truth. Rejected
question calls explicitly report that no question was shown or answered, with the required header
and choices, so the model cannot mistake a rejected invocation for an outstanding user decision.
