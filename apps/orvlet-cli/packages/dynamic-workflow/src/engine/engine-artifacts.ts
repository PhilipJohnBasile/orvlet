/**
 * engine.ts hits the oxlint max-lines limit (400) and moves the **User Product** (`artifact.*`)
 * publication / declaration / access / settlement / resume recovery into this file; the public side is still exported from engine.ts.
 *
 * ⚠ The following term means **User Product** (screenshot output published for the user to view), not RunSettlement.artifact.
 * The free function {@link EngineState} reads engine state; the WorkflowEngine method of the same name is just a thin wrapper.
 */

import { canonicalJson, inputHash } from "./hash.js";
import { ARTIFACT_CAPS } from "../facade/artifact-caps.js";
import {
  isArtifactPresetOp,
  type ArtifactContentOp,
  type ArtifactPresetOp,
} from "../facade/registry.js";
import { validateArtifactSpec } from "./artifact-spec.js";
import { heldResolution } from "./replay-order.js";
import { hashMismatch } from "./scheduler.js";
import type { EngineState } from "./engine-state.js";
import type {
  ArtifactPublishRequest,
  ArtifactRef,
  ArtifactVersionRecord,
  InstanceRef,
} from "./types.js";
import { refToString, WorkflowError } from "./types.js";

/**
 * Publish a **content artifact** (`artifact.file` / `artifact.markdown`). Effect: publishing goes through the driver into the
 * store; success returns {@link ArtifactRef}; failure **can be caught and rejected** — the script's gate is
 * `try { await artifact.file(...) } catch { …let the agent fill in… }`.
 *
 * Order:
 * 1. `nextOrdinal` → journal short-circuit: beyond inputHash, the success record returns its ArtifactRef,
 *    **failure records are rejected according to the records** (resume is crash recovery, not re-examination: a failed publish remains a failure after recovery;
 *    it will run back to the script catch. They are two different paths. (more...)**do not repeat the incident** (same report).
 * 2. Unreported: type ownership → id count limit → version cap; these three are node-level rejects (the promise may reject).
 * 3. The version is ready **before** dispatch and delivered to the driver (the store's toolCallId must carry it, one byte per version).
 * 4. `putNode(running)` → driver → success `putNode(completed)` + `artifact-published`;
 *    failure `putNode(failed)` + `artifact-failed` → reject.
 *
 * These two paths have **no node lifecycle events** (node-queued / dispatched / settled): artifacts are not nodes at these two sites;
 * a node-settled event landing on such a site will be projected into the contract `nodes[]`, and in the run panel
 * it becomes an uninterpreted unknown node.
 */
export function publishContentArtifact(
  state: EngineState,
  siteId: string,
  op: ArtifactContentOp,
  args: unknown[],
): Promise<ArtifactRef> {
  if (state.isRunSettled()) return Promise.reject(state.runError());
  const ordinal = state.nextOrdinal(siteId);
  const instance: InstanceRef = { siteId, ordinal };

  const id = args[0];
  const payload = args[1];
  // Runtime bar (character count collected at compile time) id diagnostics and facade types are the main gate: go to the non-string branch here
  // Around compilation there may only be DriverError, not Artifact* error codes — let those codes indicate only themselves
  // Each of them (probeReportItem is the code argument for "item not JSON").
  //
  // These two **do not write to the journal and emit no events**, unlike all the paths below. The reason is that they are **deterministic**:
  // The conclusion is determined only by args, with no driver return; resuming the same call must necessarily get the same rejection, so
  // No journal line is needed to keep it "stuck". A settled-failure request targets a driver that has already been performed,
  // Next time it does not have to fail again; the id can be written `artifact_id`, or the event — set one out
  // It only makes the reader think that there is a product.
  if (typeof id !== "string" || id === "") {
    return Promise.reject(
      new WorkflowError(
        "DriverError",
        `artifact.${op}: id must be a non-empty string (at ${refToString(instance)}).`,
      ),
    );
  }
  if (typeof payload !== "string") {
    return Promise.reject(
      new WorkflowError(
        "DriverError",
        op === "file"
          ? `artifact.file: path must be a string (at ${refToString(instance)}).`
          : `artifact.markdown: content must be a string (at ${refToString(instance)}).`,
      ),
    );
  }
  // `opts.primary` by**The engine**to read: driver Unknown to
  // opts All the key is released, and “all run More than one primary"is run Level facts, only the engine knows. non-Bul value and above
  // Two equal security guards — no fall, no incident.
  const primaryOption = (args[2] as { primary?: unknown } | undefined)?.primary;
  if (primaryOption !== undefined && typeof primaryOption !== "boolean") {
    return Promise.reject(
      new WorkflowError(
        "DriverError",
        `artifact.${op}: opts.primary must be a boolean (at ${refToString(instance)}).`,
      ),
    );
  }
  const hash = inputHash({ args, id, op });

  const recorded = state.journal.getNode(state.runId, siteId, ordinal);
  if (recorded !== undefined) {
    if (recorded.inputHash !== hash) {
      const err = hashMismatch(instance, recorded.inputHash, hash);
      state.failRun(err);
      return Promise.reject(err);
    }
    // Same rule as ask and world hits: a publish is an effect the script awaits, so its release
    // goes through the replay settle order. Preset declarations are synchronous and never take this path.
    if (recorded.status === "completed") {
      const { id: recordedId, version } = recorded.result as ArtifactVersionRecord;
      return heldResolution(state.holdForReplay, instance, () => ({ id: recordedId, version }));
    }
    if (recorded.status === "failed") {
      return heldResolution(state.holdForReplay, instance, () => {
        throw WorkflowError.fromJSON(recorded.error!);
      });
    }
    // status === "running": Collapse in execution, fall down again live Execute (byte copy is from idempotent,
    // The version from**already completed The number of**It is derived, so running back does not jump).
  }

  // Tagged with: this id It is already primary, This version, no matter if it is written again `primary`.
  const idState = state.artifacts.get(id);
  const primary = primaryOption === true || idState?.primary === true;
  const admission = admitArtifact(state, id, op, primary);
  if (admission !== undefined) {
    return Promise.reject(settleArtifactFailure(state, instance, hash, { id, op }, admission));
  }

  const version = (idState?.versions ?? 0) + 1;
  const publish = state.driver.executeArtifactPublish;
  if (publish === undefined) {
    // No installation driver Capacity of publication (Pure) replay / not received store of fake).**A loud name failed**,
    // Not silent downward to “publish a vacant product” — screenshots can
    // be seen, nodes to failed the lack.
    return Promise.reject(
      settleArtifactFailure(
        state,
        instance,
        hash,
        { id, op },
        new WorkflowError(
          "ArtifactStoreUnavailable",
          `Cannot publish "${id}": this host has no artifact store (at ${refToString(instance)}).`,
        ),
      ),
    );
  }

  state.journal.putNode({
    runId: state.runId,
    siteId,
    ordinal,
    kind: "artifact",
    inputHash: hash,
    status: "running",
    artifactId: id,
  });

  const request: ArtifactPublishRequest = {
    runId: state.runId,
    siteId,
    ordinal,
    op,
    id,
    version,
    ...(op === "file" ? { path: payload } : { content: payload }),
    ...(args[2] === undefined ? {} : { opts: args[2] }),
  };
  return publish.call(state.driver, request).then(
    (record) => settleArtifactPublish(state, instance, hash, { id, op, version, primary }, record),
    (cause: unknown) => {
      const err =
        cause instanceof WorkflowError
          ? cause
          : new WorkflowError("DriverError", `Artifact publish failed: ${op} "${id}".`, {
              cause,
            });
      throw settleArtifactFailure(state, instance, hash, { id, op }, err);
    },
  );
}

/**
 * Declaration of one**Prepared Products**(`artifact.chart` / `table` / `metrics` / `board`). Signed by: synchronized
 * No return value **without driver** — a statement has nothing to expect.
 *
 * in order:`nextOrdinal` → The fate is back → spec Form of Testing
 * → same id Is there any statement? the same canonical ⇒ idempotent no-op (Not a new one, not a new one; ⇒ failRun
 * → The upper limit → `putNode(completed)` + `artifact-published`.
 *
 * Three Failures ( spec illegal / same id otherwise spec / Over the limit is all failRun Not to refuse: void Return without rejection
 * The corridor, and `report` The two top limits are the same argument.
 */
export function declarePresetArtifact(
  state: EngineState,
  siteId: string,
  op: ArtifactPresetOp,
  args: unknown[],
): void {
  if (state.isRunSettled()) return; // and report / log same
  const ordinal = state.nextOrdinal(siteId);
  const instance: InstanceRef = { siteId, ordinal };

  const id = args[0];
  if (typeof id !== "string" || id === "") {
    state.failRun(
      new WorkflowError(
        "DriverError",
        `artifact.${op}: id must be a non-empty string (at ${refToString(instance)}).`,
      ),
    );
    return;
  }
  const spec = args[1];
  const hash = inputHash({ args, id, op });

  const recorded = state.journal.getNode(state.runId, siteId, ordinal);
  if (recorded !== undefined) {
    if (recorded.inputHash !== hash) {
      state.failRun(hashMismatch(instance, recorded.inputHash, hash));
      return;
    }
    return; // replay Weight: Silent jumping over (with report)
  }

  const problem = validateArtifactSpec(op, spec);
  if (problem !== undefined) {
    state.failRun(
      new WorkflowError(
        "ArtifactSpecInvalid",
        `Artifact "${id}" has an invalid spec (at ${refToString(instance)}): ${problem}`,
      ),
    );
    return;
  }

  const canonical = canonicalJson(spec);
  const idState = state.artifacts.get(id);
  if (idState !== undefined) {
    if (idState.kind !== op) {
      state.failRun(
        new WorkflowError(
          "ArtifactKindMismatch",
          `Artifact id "${id}" is already a ${idState.kind} and cannot be declared as a ${op} ` +
            `(at ${refToString(instance)}). An id belongs to one artifact kind for the whole run; ` +
            `use a different id.`,
        ),
      );
      return;
    }
    if (idState.spec === canonical) return; // idempotent no-op: No new events, no new events
    state.failRun(
      new WorkflowError(
        "ArtifactRedeclared",
        `Artifact "${id}" was already declared with a different spec (at ${refToString(instance)}). ` +
          `The spec for one id must stay identical (an identical re-declaration is a no-op); ` +
          `declare it once at the top of the script.`,
      ),
    );
    return;
  }
  // `primary` entered canonical spec, So with id Changing the flag ArtifactRedeclared (It has been rejected; there is only left
  // **New** id want to be primary and other id it is already — the people
  // who were not rejected the trail, failRun.
  const wantsPrimary = (spec as { primary?: unknown }).primary === true;
  const holder = wantsPrimary ? primaryArtifactId(state) : undefined;
  if (holder !== undefined && holder !== id) {
    state.failRun(
      new WorkflowError(
        "ArtifactPrimaryConflict",
        primaryConflictMessage(id, holder, `declare "${id}" without primary`, instance),
      ),
    );
    return;
  }
  if (state.artifacts.size >= ARTIFACT_CAPS.maxArtifactsPerRun) {
    state.failRun(
      new WorkflowError(
        "ArtifactCapExceeded",
        `Cannot declare "${id}": this run already has ${ARTIFACT_CAPS.maxArtifactsPerRun} artifact ` +
          `ids, the maximum. Reuse an existing id or publish fewer artifacts.`,
      ),
    );
    return;
  }

  // The statement is**Writing once**(same report): There is no access and settlement driver Calling, nothing can fail in the middle.
  const record = presetRecord(id, op, spec);
  state.artifacts.set(id, {
    kind: op,
    spec: canonical,
    versions: 1,
    ...(wantsPrimary ? { primary: true as const } : {}),
  });
  state.journal.putNode({
    runId: state.runId,
    siteId,
    ordinal,
    kind: "artifact",
    inputHash: hash,
    status: "completed",
    result: record,
    artifactId: id,
  });
  state.record({ type: "artifact-published", instance, artifact: record });
}

/**
 * Access to the content of the product: Type of affiliation → id The number limit → The limit of the number of versions. return the reason for refusal,`undefined` That is release.
 *
 * All three are **node level** rejected (the content of the member has
 * promise the triangle of the triangle with the same name —
 * The family can only failRun. The same fact, two channels, the difference is in the return type rather than the severity.
 */
function admitArtifact(
  state: EngineState,
  id: string,
  op: ArtifactContentOp,
  primary: boolean,
): WorkflowError | undefined {
  const idState = state.artifacts.get(id);
  if (idState !== undefined && idState.kind !== op) {
    return new WorkflowError(
      "ArtifactKindMismatch",
      `Artifact id "${id}" is already a ${idState.kind} and cannot be published as a ${op}. An id ` +
        `belongs to one artifact kind for the whole run (publishing the same id again creates a ` +
        `new version, and a version cannot change what it is); use a different id.`,
    );
  }
  // Primary key conflict takes precedence over capacity limits: report that artifact is already delivered rather than capacity reached.
  const holder = primaryConflict(state, id, primary);
  if (holder !== undefined) {
    return new WorkflowError(
      "ArtifactPrimaryConflict",
      primaryConflictMessage(id, holder, `publish "${id}" without primary`, undefined),
    );
  }
  if (idState === undefined && state.artifacts.size >= ARTIFACT_CAPS.maxArtifactsPerRun) {
    return new WorkflowError(
      "ArtifactCapExceeded",
      `Cannot publish "${id}": this run already has ${ARTIFACT_CAPS.maxArtifactsPerRun} artifact ` +
        `ids, the maximum. Publish a new version of an existing id instead.`,
    );
  }
  if (idState !== undefined && idState.versions >= ARTIFACT_CAPS.maxVersionsPerArtifact) {
    return new WorkflowError(
      "ArtifactVersionCapExceeded",
      `Artifact "${id}" already has ${idState.versions} versions, the maximum of ` +
        `${ARTIFACT_CAPS.maxVersionsPerArtifact}. Publish the final content in fewer versions.`,
    );
  }
  return undefined;
}

/**
 * Successful product release: Falling completed to + Accounting + The hair `artifact-published`, Return to the script ref.
 *
 * The identity ( id / Type of / The version is all**The engine itself**(`issued`), rather than driver Returning
 * Field: Version number is engine press journal Give it down and let it turn around driver Go around and read back
 * There is only one place that can be incompatible. Driver the record is
 * responsible for what it really possesses — uri / bytes /
 * contentType / sourcePath — the whole falls journal.
 */
function settleArtifactPublish(
  state: EngineState,
  instance: InstanceRef,
  hash: string,
  issued: { id: string; op: ArtifactContentOp; version: number; primary: boolean },
  record: ArtifactVersionRecord,
): ArtifactRef {
  if (state.isRunSettled()) throw state.runError();
  // Distance between access and settlement driver Returning: Two parallel primary The publication can be accessed. check again at the time of payment,
  // The path of failure — failed I don’t know the flag, so journal there
  // will never be two completed of primary.
  const holder = primaryConflict(state, issued.id, issued.primary);
  if (holder !== undefined) {
    throw settleArtifactFailure(
      state,
      instance,
      hash,
      issued,
      new WorkflowError(
        "ArtifactPrimaryConflict",
        primaryConflictMessage(issued.id, holder, `publish "${issued.id}" without primary`, instance),
      ),
    );
  }
  // Flag by engine cover: driver The record is only responsible for what it really owns ( uri / bytes / contentType / sourcePath).
  const stored: ArtifactVersionRecord = issued.primary ? { ...record, primary: true } : record;
  state.journal.putNode({
    runId: state.runId,
    siteId: instance.siteId,
    ordinal: instance.ordinal,
    kind: "artifact",
    inputHash: hash,
    status: "completed",
    result: stored,
    artifactId: issued.id,
  });
  state.artifacts.set(issued.id, {
    kind: issued.op,
    versions: issued.version,
    ...(issued.primary ? { primary: true as const } : {}),
  });
  state.record({ type: "artifact-published", instance, artifact: stored });
  return { id: issued.id, version: issued.version };
}

/** this run Currently primary id (No more than one; no more than one undefined. from `state.artifacts` and the origin, resume It is naturally consistent. */
function primaryArtifactId(state: EngineState): string | undefined {
  for (const [id, idState] of state.artifacts) if (idState.primary) return id;
  return undefined;
}

/** `id` Want to be primary while**Other of** id It is already ⇒ Return to that id; otherwise undefined (Not want to be / It is it itself). */
function primaryConflict(state: EngineState, id: string, primary: boolean): string | undefined {
  if (!primary) return undefined;
  const holder = primaryArtifactId(state);
  return holder === undefined || holder === id ? undefined : holder;
}

function primaryConflictMessage(
  id: string,
  holder: string,
  fix: string,
  instance: InstanceRef | undefined,
): string {
  const where = instance === undefined ? "" : ` (at ${refToString(instance)})`;
  return (
    `Cannot mark "${id}" as primary${where}: "${holder}" is already this run's primary artifact. ` +
    `A run has one deliverable; ${fix}, or publish it as a new version of "${holder}".`
  );
}

/**
 * Content Products Release Failed: Fallen failed to + The hair `artifact-failed`, Return to the mistake.
 *
 * It is a good idea to re-establish the health ( settled failure must be in journal And otherwise resume will take one time
 * It is written by script catch failure to run again — that’s exactly
 * “resume the fall is not a re-examination.”
 *
 * node-settled The reader
 * They will bring it into `nodes[]` and according to site id go to the
 * picture to find the matching nodes, and the product site does not enter
 * any picture — it will be run
 * The panel becomes an uninterpreted unknown nod.`artifact-failed` With rendering a failure card what you need
 * (id / Type of / Structured errors), not taking a step of work. success is the same side `artifact-published`.
 */
function settleArtifactFailure(
  state: EngineState,
  instance: InstanceRef,
  hash: string,
  issued: { id: string; op: ArtifactContentOp },
  error: WorkflowError,
): WorkflowError {
  const json = error.toJSON();
  state.journal.putNode({
    runId: state.runId,
    siteId: instance.siteId,
    ordinal: instance.ordinal,
    kind: "artifact",
    inputHash: hash,
    status: "failed",
    error: json,
    artifactId: issued.id,
  });
  state.record({
    type: "artifact-failed",
    instance,
    id: issued.id,
    op: issued.op,
    error: json,
  });
  return error;
}

/**
 * resume Recovery: to take journal in one line**Completed**The product records and enter the memory state.
 *
 * **only completed go to recognize id**: failed publication is not id, no
 * type, no version. This is not just a short picture —
 * Failed by `result` It is empty, the species does not recover, if it is live The side recognizes resume The side cannot recognize,
 * The same script will get two sets of upper accounts before the collapse. the type of conflict other compilation period diagnosis, the operation period
 * (`ArtifactKindMismatch`)It’s the one who really published success id.
 */
export function rememberArtifactRow(
  state: EngineState,
  id: string | undefined,
  result: unknown,
): void {
  if (id === undefined || id === "") return;
  const record = (result ?? undefined) as ArtifactVersionRecord | undefined;
  if (record?.kind === undefined) return;
  const existing = state.artifacts.get(id);
  const spec = record.spec === undefined ? existing?.spec : canonicalJson(record.spec);
  const primary = record.primary === true || existing?.primary === true;
  state.artifacts.set(id, {
    kind: record.kind,
    ...(spec === undefined ? {} : { spec }),
    versions: (existing?.versions ?? 0) + 1,
    ...(primary ? { primary: true as const } : {}),
  });
}

/** to be id Is it declared as**Prepared**The product (`report` the legal objectives of the label). */
export function isDeclaredPreset(state: EngineState, id: string): boolean {
  const idState = state.artifacts.get(id);
  return idState !== undefined && isArtifactPresetOp(idState.kind);
}

/** The declared preparation id (the dictionary order) — only used to
 * `ArtifactUndeclared` the news can be written. */
export function declaredPresetIds(state: EngineState): string[] {
  return [...state.artifacts.entries()]
    .filter(([, idState]) => isArtifactPresetOp(idState.kind))
    .map(([id]) => id)
    .sort();
}

/**
 * The record of the pre-declamation.`title` / `description` from spec by R**to raise**: The Reader of the Card ( run the side,
 * Notification, center) only get this record, not to be dissolved to show a title spec; spec It remains, the renderer needs
 * Full form. Version is permanent 1 — no version of the statement, it’s
 * only one time.
 */
function presetRecord(id: string, op: ArtifactPresetOp, spec: unknown): ArtifactVersionRecord {
  const options = (spec ?? {}) as { title?: unknown; description?: unknown; primary?: unknown };
  return {
    id,
    kind: op,
    version: 1,
    ...(typeof options.title === "string" ? { title: options.title } : {}),
    ...(typeof options.description === "string" ? { description: options.description } : {}),
    spec,
    ...(options.primary === true ? { primary: true as const } : {}),
  };
}
