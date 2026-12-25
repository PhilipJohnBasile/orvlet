# Career search and human-reviewed candidate evidence

Parity row 1533 (specs/openai-announcement-parity-2025-2026.md, "Row1533"). A career workspace keeps
a local project's selected goals, job listings with their job-related criteria, candidate material
(files in the project) and criterion-linked evidence with visible uncertainty, so that a human
reviewer can decide. The workspace never scores a person on a protected trait, never decides for the
reviewer, and never delivers anything externally: the only outputs are reviewed drafts the user saves
as files.

## Ownership

- **Owner**: `ICareerService` on the Local Host, local projects only. A workspace belongs to the project
  key `workspaceIdentity?.trim() || workspacePath`; another key reads "There is no such career
  workspace in this project." A remote identity is refused. Files:
  `{dataRoot}/career/career-<16 hex>.json`, private, atomic, under that file's lock. A damaged file is
  preserved and counted. Limits: 20 workspaces per project, 20 goals, 20 sources, 20 listings with
  20 criteria each, 20 candidates, 20 members, 400 evidence entries, 200 decisions.
- **UI**: task menu → Advanced → **Career workspace…** (local projects), or the `career` answer card.
  The dialog uses the service through the workspace services hook and saves files through
  `IPlatformService.saveFile`. Main owns only the save dialog.
- Nothing here contacts a jobs platform, a mail account or a calendar. Pure rules live in
  `@orvlet/shared/career-evidence`; the service adds file access and ownership.

## Roles

A workspace has one role, chosen at creation and never changed:

- **jobseeker**: the user's goals, listings they consider, their own material as the single
  candidate ("You"), and the decisions **Apply** or **Skip** per listing. Drafts: application text
  and interview practice questions.
- **employer**: one or more listings being hired for, several candidates, the reviewing members, and
  the decisions **Advance**, **Hold** or **Reject** per candidate and listing. Drafts: an outreach
  message and an interview-time proposal.

A method that belongs to the other role is refused ("Reviewers belong to an employer workspace.";
"Application drafts belong to a jobseeker workspace."). The two roles never share a file.

## Sources

A source is a file inside the project (relative path, no `..`, symlinks must resolve inside, at most
5 MiB). Adding one records its SHA-256 and size. Every read reports the source status: `ok`, `changed`
(hash differs) or `missing` (deleted, moved or no longer readable). Kinds: `listing`, `candidate` and
`other`. **Remove** deletes the source from the workspace and withdraws every evidence entry that
cites it: the entry stays in the file as `withdrawn` with the reason `source-removed`, its quote is
dropped, and it no longer counts. A deleted file on disk keeps the entries but reports them as
`source-missing` and withholds the quote; restoring the file restores them.

## Listings and criteria

A listing has a title, an optional source, `postedOn`, `closesOn` and `checkedOn` dates (`YYYY-MM-DD`,
real dates) and 1–20 criteria. A criterion has a short job-related text and a kind, `required` or
`preferred`. A listing is **stale** when `closesOn` is before the client's local date or `checkedOn`
is more than 30 days before it; a stale listing shows why, its assessment is marked stale and no
draft is prepared for it until the listing is corrected (a new `checkedOn` or `closesOn`).

**Protected traits.** Criteria, evidence quotes, evidence notes and decision reasons are checked
against a fixed list of protected or irrelevant demographic traits (age or date of birth, gender or
sex, race or ethnicity, religion, national origin or nationality, marital or family status, pregnancy,
disability, sexual orientation, a photo or appearance). Text that names one is refused with the trait
named ("Criteria must be job-related; this one names age."). The assessment therefore counts only
job-related criteria. Work authorization is not a protected trait and is allowed.

**Corrections.** **Correct** opens the listing form with that listing's current values, replacing
whatever an open form held (a refused new listing, another listing). Saving a changed listing records each changed field (`from` → `to`, time) in the
listing's history (the last 10). Removing a criterion withdraws its evidence (`criterion-removed`).

## Evidence and the assessment

An evidence entry links one listing criterion and one candidate to a quote from one source, with an
uncertainty, `none`, `partial` (the quote supports the criterion in part) or `unclear`, and an
optional note. The entry records the source hash at the time it was added, who added it (an employer
member, or the user), its origin (`user` or `suggested`) and whether it was reviewed.

**Verification is from the file, not the claim.** On every read the quote is searched, whitespace-
folded and case-insensitive, in the current content of its source. The state is `verified` (found),
`unverified` (the source changed and the quote is no longer there), `source-missing`, `withdrawn`, or
`suggested` (not reviewed yet). Only a reviewed, verified entry can support a criterion.

`assessCandidate` (pure) grades each criterion of a listing for a candidate:

- **met**: at least one supporting entry with uncertainty `none`;
- **uncertain**: supporting entries exist but all are `partial` or `unclear`, or an entry's quote is
  unverified; the reasons are listed;
- **missing**: no supporting entry (a missing fact; listed as "No evidence yet").

The assessment lists the counts of required and preferred criteria met, uncertain and missing, the
entries behind each criterion, the withheld entries with their reasons, and the listing's stale
reason. It contains no numeric score and no ranking; candidates are shown in the order they were
added. It is recomputed from the current files on each read and never stored.

## Members and revocation (employer)

Members are reviewers, `reviewer` or `hiring-manager`, with status `active` or `revoked`. Evidence
entries and decisions record the member who made them. **Revoke** stops the member: new entries or
decisions "by" that member are refused, and every entry they added that no active member confirmed is
withdrawn (`membership-revoked`) and stops counting. **Confirm** by an active member re-attributes an
unreviewed or withdrawn-by-revocation entry to that member, after which it counts again. Decisions a
revoked member made earlier stay in the history, marked as made by a member whose access was revoked;
they are never rewritten. Reinstating a member is a new member record.

## Human decisions

A decision (`apply`/`skip` for a jobseeker; `advance`/`hold`/`reject` for an employer, with the
member who decided) carries a reason, the time and the assessment counts at that moment. Decisions are
only recorded through the dialog's decision controls; nothing in the assessment, a changed source, a
suggested card or a revoked member changes or removes a decision. The latest decision per listing and
candidate is shown next to the assessment; earlier ones remain in the history. A decision reason that
names a protected trait is refused.

## Suggestions from answers

The `career` answer card (Full guidance only; specs/intelligent-answers.md, "Learning and domain
cards") shows a listing the model summarized (title, criteria), evidence it proposes. The card must carry the listing fields inside `listing`; a flattened card (title, criteria or closing dates at the top level) is refused by the parser and the card is not shown, rather than reshaped. Refused cards keep their raw source text for diagnosis in the real-app fixture (criterion,
source path, quote, uncertainty) and the facts it could not find. **Review in a career workspace**
opens the dialog with the suggestion pending; **Add to “workspace”** adds the listing's criteria that
pass the protected-trait check (refused ones are listed), adds each cited source that is a readable
project file (others are listed as not added), and stores each entry as `suggested`, unreviewed. An
entry whose quote or note names a protected trait is refused with the trait and listed. A suggested
entry never counts until the user (or an active member) accepts it; **Reject** removes it. Quotes are
verified against the file at review time like every other entry.

Since 2026-10-17 a desktop model shows the card through the AnswerCard tool (specs/intelligent-answers.md,
"Constrained card generation"), offered by Full and, from a 32K window, by Compact. The tool's input schema is the card's
shape, so llama.cpp and the Orvlet Engine constrain the generated record, and the tool refuses a card
whose evidence names a criterion or source it does not list, or quotes words that are not in the
cited project file, with the path, so the model can correct it. The parser and every review rule above are unchanged: the tool adds no field and accepts nothing
the parser refuses.

## Drafts: prepared, reviewed, saved; never sent

Each draft is built by `prepare…` from the current files, returned as text and shown in full in the
dialog. **Save…** writes it through the platform save dialog, only on that click; a cancelled or
failed save says so, and nothing is recorded as sent. Every draft states "Prepared by Orvlet for your
review; nothing was sent, submitted or scheduled." There is no "submitted", "sent" or "invited" state.

- **Application draft** (jobseeker, Markdown): the listing, the goals, each criterion with its verified
  evidence quotes and source paths, the uncertain and missing facts to address, and the decision if any.
- **Interview practice** (jobseeker, Markdown): one question per criterion, starting with the missing
  and uncertain ones, each naming what evidence exists.
- **Outreach message** (employer, Markdown): addressed to the candidate's label, the listing, the
  criteria met with evidence, the facts to confirm, and the latest human decision; it names the
  member who prepared it. Sending it is a separate action through the user's own mail account and its
  normal approval; the workspace has no send control.
- **Interview proposal** (employer, `.ics`, `METHOD:PUBLISH`): a tentative all-day or timed event with
  the candidate label and listing, `STATUS:TENTATIVE`, and the no-send sentence in the description. It
  is a file the user may attach to their own invitation; no calendar account is written.

## Connector availability

The dialog shows `careerConnectorAvailability(ACCOUNT_CONNECTOR_KINDS)`: Orvlet has no jobs-platform
connector (none of the account connector kinds is one), so listings come only from files the user
selected, and announced partnerships or planned jobs platforms do not add one. The mail and
Google/Microsoft 365 account connectors remain the only external delivery routes, each with its own
approval, and the workspace never calls them.

## Acceptance (row 1533)

- Service and pure tests: a private file reopened by a new instance, project isolation and remote
  refusal, role refusal; sources inside the project only, hashes, changed and missing status, removal
  withdrawing evidence; stale listings by closing and check dates and their repair; corrections with
  history; protected-trait refusal for criteria, quotes, notes and reasons; evidence verified from the
  file, unverified after the quote changes, missing after deletion and restored after the file returns;
  the assessment's met, uncertain and missing results, no score, and a demographic line added to a
  candidate file leaving the assessment unchanged; members revoked with their unconfirmed evidence
  withdrawn, a confirmed entry counting again, refusal of actions by a revoked member and earlier
  decisions kept; decisions preserved across source change, re-assessment and revocation; suggestions
  kept unreviewed, protected criteria refused, unknown sources listed, accept and reject; each draft
  prepared without writing, with its no-send sentence and no sent state; a damaged file preserved;
  connector availability with no jobs platform.
- Card tests: the parser accepts the fixture and refuses invalid shapes with their path; the real
  answer block shows the criteria, quotes, uncertainty and missing facts, offers review only with a
  local scope and the service, and has no send, submit or apply control.
- Real Electron with a real local model (isolated profile, mock keychain, a small GGUF served through
  llama-server on loopback; synthetic listing and candidate files written by the fixture): a jobseeker
  workspace with a goal, a listing from a file, the user's material, evidence verified from the file,
  the card's suggestion added, accepted and rejected, an uncertain and a missing fact shown, a
  protected-trait criterion refused, a stale listing after a changed closing date and its repair, an
  application draft saved only on click, and a cancelled save writing nothing. An employer workspace
  with two members and two candidates: evidence by each member, a human Advance decision, a source
  file edited (quote kept, a demographic line added) leaving the assessment and decision unchanged, a
  quote removed from the file turning its entry unverified, a source deleted on disk withholding its
  quote, a member revoked withdrawing their unconfirmed entry and refusing their decision while the
  earlier decision stays, an active member confirming the entry, an outreach draft and an interview
  proposal saved to stubbed paths. After a full restart both workspaces, their decisions, revocation
  and withdrawn entries are restored. No page request leaves loopback, and no draft is delivered by
  any control: application submission, outreach and calendar writes keep their existing authority and
  exact payload review in their own owners, and preparing a draft never reaches them.

## Executed

- `pnpm exec tsx --test packages/shared/test/career-evidence.test.ts` and `packages/services/test/careerEvidence.test.ts`: 23/23 pass.
- `cd packages/ui && pnpm exec tsx --test test/interactiveAnswerCareer.test.tsx`: 3/3 pass.
- `pnpm exec tsc -b packages/ui`: exit 0 (after the listing-form `key` fix).
- `pnpm -r --filter "./apps/orvlet-cli/packages/*" build && node scripts/build-desktop-agent-cli.mjs`: exit 0.
- `pnpm run build:no-runtime-assets` in `packages/desktop`: exit 0.
- Real-app fixture `tests/fixtures/career-evidence-real-app.row1533.mjs` with llama-server 0.6.0 and two small GGUFs
  (Qwen3-0.6B-Q4_K_M, Qwen3-4B-Instruct-2507-Q4_K_M): both FAILED at the model phase ("the real model did not produce a career card").
  The model returned the card as several JSON fragments rather than one card object, so no UI checks ran.

## Not run

- The real Electron acceptance past the model phase (jobseeker and employer scenarios, restart, drafts): blocked by the model step above.
- `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check` (full gate is the controller's).
