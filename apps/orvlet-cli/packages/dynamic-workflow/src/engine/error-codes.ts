/**
 * Workflow error codes (split from `types.ts`, which re-exports them).
 */

/**
 * Stable error code. differentiate node Rejection of individual ask of promise)and run The whole (to make the whole) run failure):
 * - node of grade: ValidationFailed / ResultNotSubmitted / DriverError / Cancelled / ContextLimit /
 *   WorldReadCapExceeded — one time the world read more than that op the
 *   limit (`files.grep`: 2000 in order or
 *   256KB First to reject, first to reject`git.diff`: 512KB; see `facade/world-read-caps.ts`). It is node grade
 *   rather than run The class is based on**Refusing to pass**Instead of gravity: the world read back a script power `catch` of
 *   promise, therefore"shortened pattern or add one glob"It is a script that can really go**No**to enter
 *   DriverError — the limit is that the script can be re-written by their
 *   contract, but by matching message the text distinguishes both
 *   It is precisely the purpose of this common type of existence to be prevented.
 * - run of grade: InputHashMismatch / UnknownActor / MissingAskSpec /
 *   DuplicateActorName — the same run two times within createActor get the
 *   same **not empty** effective name
 *   (Effective Name = normalizePersona after the `spec.name`, persona.name Pressed name The rule is right
 *   **all** run It is valid and not just modified run: The name actor is amend-resume Cache imported identity key, and any
 *   run all of the future modified potential front drives, the front drives
 *   will be re-named to allow imports to match differences. Anonymous
 *   (name missing or empty string) is not checked, not allowed — the cost
 *   is no cache qualification.
 *   The name of the word is another compilation period courtesy The diagnosis ( analysis/actor-names.ts), But the dynamic name can only be checked during the operation period,
 *   This is the real door.
 *   ReportCapExceeded — a run more than 256 a single report, or a single
 *   report item more of sequence 32KB
 *   (see `facade/report-caps.ts`). It is run Classes and not node Class, and above WorldReadCapExceeded of
 *   Differentiate equality, the opposite conclusion:`report` return `void`, The script**no**can catch The trail, except run No place to put.
 *   And that is why these two numbers must be broad to the logical script
 *   that never encounter — the script writer cannot write the way to
 *   recovery.
 *   It is not intentionally in DriverError: The limit is that the script can be based on rewrite its contract.
 * - The construction period ( run Not yet started, the engine structure function is synchronized and thrown out: ScriptHashMismatch
 * - The host (**the engine is not produced**): Interrupted — have that run
 *   the process is gone before the settlement, by the host
 *   The next time the building is shut down the line forever running The record. it must be**The Independent Code**Not to recycle DriverError: The script
 *   Wrong and coded DriverError (`dynamic-workflow-runtime/src/harness.ts`), If both are equal,
 *   Independent error codes distinguish process termination from script execution errors, avoiding reliance on parsing message strings.
 *   ProviderStop — a sub-agent (or tool side) model request collapses **the
 *   certainty** model side error (certification failure,
 *   The model is not in the package, the quota is exhausted……), driver let
 *   run using `stopped(provider)` Stop rather than let the nodes fail; structuring clearly `providerStop`. It is host class
 *   The engine is only in `stop("provider", error)` It was like a box.
 * The process judges all using the code here, never matching the wrong text.
 */
export type WorkflowErrorCode =
  | "ValidationFailed"
  | "ResultNotSubmitted"
  | "DriverError"
  | "WorldReadCapExceeded"
  | "Cancelled"
  | "ContextLimit"
  | "ReportCapExceeded"
  | "InputHashMismatch"
  | "UnknownActor"
  | "MissingAskSpec"
  | "DuplicateActorName"
  | "InvalidActorTools"
  | "InvalidActorIsolation"
  | "InvalidActorModel"
  | "ScriptHashMismatch"
  | "Interrupted"
  | "ProviderStop"
  // ——————————— User-facing products ———————————
  // ⚠ Category: every artifact in this group is a **user-facing product** (the script
  // publishes it for the user to see), and `RunSettlement.artifact` (the top-level
  // return value) does not matter.
  //
  // The channel is split by **members** and WorldReadCapExceeded / ReportCapExceeded
  // distinguish the same argument: content members (`file`/`markdown`) return a promise,
  // so the script can catch it and the node level refuses; preset members return void,
  // so there is nowhere to refuse entry and the same fact is a failRun. The three
  // driver-side codes (Missing/Outside/TooLarge/StoreUnavailable) can only come from
  // content members, and they are constant at the node level.
  | "ArtifactSourceMissing"
  | "ArtifactPathOutsideWorkspace"
  | "ArtifactTooLarge"
  | "ArtifactStoreUnavailable"
  | "ArtifactVersionCapExceeded"
  | "ArtifactKindMismatch"
  | "ArtifactCapExceeded"
  | "ArtifactSpecInvalid"
  | "ArtifactRedeclared"
  | "ArtifactUndeclared"
  // The second id Want to be primary: The content member is a nod-level rejection,
  // The predefined members are failRun — the same boundary with several
  // above.
  | "ArtifactPrimaryConflict";
