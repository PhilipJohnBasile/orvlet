/* oxlint-disable eslint(max-lines) -- One Local Host owner for the connectors, the review run lifecycle, quarantine and decisions, so admission, revocation and revision checks share one state. */
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Encounter reviews on the Local Host (specs/encounter-review.md, row 1535): read-only FHIR
// connectors in `{dataRoot}/encounter-review/connectors.json`, one private review file per review,
// owned by a local project and written atomically under its lock. A run reads the selected record,
// applies the guideline's checkpoint rules and is quarantined when the record changed or the result
// duplicates an earlier one. Decisions are bound to the exact revision and re-confirmed against the
// server. Nothing is ever written to the record server.
import { createHash, randomBytes } from "node:crypto";
import { lstat, readdir, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import {
  ADVISORY_NOTICE,
  currentDecisions,
  DECISION_ACTIONS,
  ENCOUNTER_DECISION_TEXT_MAX_CHARS,
  ENCOUNTER_GUIDELINE_MAX_BYTES,
  ENCOUNTER_MAX_CONNECTORS,
  ENCOUNTER_MAX_DECISIONS,
  ENCOUNTER_MAX_NOTES,
  ENCOUNTER_MAX_REVIEWS,
  ENCOUNTER_REVIEW_FORMAT,
  FHIR_ID_PATTERN,
  GuidelineFormatError,
  observationCodesAtCheckpoint,
  parseGuideline,
  reviewEncounter,
  reviewFileSchema,
  reviewOutcome,
  reviewOutcomeSentence,
  revisionDifference,
  type EncounterReviewFile,
  type GuidelineFile,
  type QuarantineReason,
} from "@orvlet/shared/encounter-review";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import type {
  EncounterConnectorView,
  EncounterProjectRef,
  EncounterReviewRef,
  EncounterReviewSummary,
  EncounterReviewView,
  IEncounterReviewService,
} from "./encounterReview.js";
import { createFhirReadClient, FhirReadError, normalizeFhirBaseUrl } from "./fhirReadClient.js";
import { listEncounterNotes, noteDate, noteStatus, noteTitle, patientSummary, readEncounterHeader, readRevisionParts, readSnapshot, versionOf } from "./fhirSnapshot.js";

const NOT_FOUND = "There is no such encounter review in this project.";
const REVOKED = "Access to this record source was revoked.";
const OFFLINE = "Work offline is on, so Orvlet will not contact the record server.";
const MAX_WAIT_MS = 30_000;

export class EncounterReviewRequestError extends Error {}

const connectorFileSchema = z
  .object({
    format: z.literal("orvlet-encounter-connectors/1"),
    connectors: z.array(z.object({ id: z.string(), title: z.string(), baseUrl: z.string(), enabled: z.boolean(), addedAt: z.number(), changedAt: z.number() }).strict()),
  })
  .strict();
type ConnectorFile = z.infer<typeof connectorFileSchema>;
type Connector = ConnectorFile["connectors"][number];

const reviewIdSchema = z.string().regex(/^review-[0-9a-f]{16}$/u);
const titleSchema = z.string().trim().min(1).max(80);

/** Test hooks; production passes none. */
export interface EncounterReviewHooks {
  /** Runs after the record was read and before the result is written; `signal` is the run's. */
  afterRead?: (reviewId: string, signal: AbortSignal) => Promise<void>;
}

function scopeOf(ref: EncounterProjectRef): { workspaceKey: string; workspacePath: string } {
  if (ref.workspaceIdentity?.trim() && isRemoteWorkspaceIdentity(ref.workspaceIdentity)) {
    throw new EncounterReviewRequestError("Encounter reviews belong to a project on this Mac.");
  }
  if (!ref.workspacePath) throw new EncounterReviewRequestError("Open a local project first.");
  return { workspaceKey: ref.workspaceIdentity?.trim() || ref.workspacePath, workspacePath: ref.workspacePath };
}

function fhirId(value: unknown, what: string): string {
  if (typeof value !== "string" || !FHIR_ID_PATTERN.test(value)) throw new EncounterReviewRequestError(`Enter the ${what} id as it appears on the record server.`);
  return value;
}

/** A file inside the project (symbolic links must resolve inside), at most 2 MiB. */
async function readProjectFile(root: string, relativePath: string): Promise<{ sha256: string; text: string } | null> {
  if (!relativePath || relativePath.startsWith("/") || relativePath.split("/").some((part) => part === ".." || part === "")) return null;
  try {
    const realRoot = await realpath(root);
    const target = await realpath(join(realRoot, relativePath));
    if (!target.startsWith(`${realRoot}/`)) return null;
    const info = await lstat(target);
    if (!info.isFile() || info.size > ENCOUNTER_GUIDELINE_MAX_BYTES) return null;
    const bytes = await readFile(target);
    return { sha256: createHash("sha256").update(bytes).digest("hex"), text: bytes.toString("utf8") };
  } catch {
    return null;
  }
}

const revisionKeyOf = (parts: readonly string[]) => createHash("sha256").update(parts.join("\n")).digest("hex");
const guidelinePart = (review: Pick<EncounterReviewFile, "guideline">) => `Guideline/${review.guideline.id}/_history/${review.guideline.version}#${review.guideline.sha256.slice(0, 16)}`;
const recordParts = (parts: readonly string[]) => parts.filter((part) => !part.startsWith("Guideline/"));
const idOf = (reference: string) => reference.slice(reference.indexOf("/") + 1);

function failureText(error: unknown): string {
  if (error instanceof FhirReadError || error instanceof GuidelineFormatError || error instanceof EncounterReviewRequestError) return error.message;
  return "The review could not be completed.";
}

export function createEncounterReviewService(options: {
  dataRoot: () => string;
  fetch: typeof globalThis.fetch;
  isOffline?: () => Promise<boolean>;
  now?: () => number;
  requestTimeoutMs?: number;
  hooks?: EncounterReviewHooks;
}): IEncounterReviewService {
  const now = options.now ?? Date.now;
  const directory = () => join(options.dataRoot(), "encounter-review");
  const connectorsPath = () => join(directory(), "connectors.json");
  const pathOf = (reviewId: unknown) => {
    if (!reviewIdSchema.safeParse(reviewId).success) throw new EncounterReviewRequestError(NOT_FOUND);
    return join(directory(), `${reviewId as string}.json`);
  };
  /** Running reviews: one per connector, patient and encounter. */
  const runs = new Map<string, { controller: AbortController; connectorId: string; encounterKey: string; done: Promise<void> }>();

  // ----- connectors
  async function readConnectors(): Promise<ConnectorFile> {
    let text: string;
    try {
      text = await readFile(connectorsPath(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { format: "orvlet-encounter-connectors/1", connectors: [] };
      throw error;
    }
    const parsed = connectorFileSchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new EncounterReviewRequestError("The record connector file is damaged; it was kept as it is.");
    return parsed.data;
  }
  const connectorViews = (file: ConnectorFile): EncounterConnectorView[] => file.connectors.map(({ id, title, baseUrl, enabled, addedAt }) => ({ id, title, baseUrl, enabled, addedAt }));
  async function changeConnectors(edit: (file: ConnectorFile) => ConnectorFile): Promise<ConnectorFile> {
    return withFileLock(connectorsPath(), async () => {
      const next = edit(await readConnectors());
      await atomicWritePrivateTextFile(connectorsPath(), `${JSON.stringify(connectorFileSchema.parse(next), null, 2)}\n`);
      return next;
    });
  }
  async function connectorOf(connectorId: string): Promise<Connector | null> {
    return (await readConnectors()).connectors.find((connector) => connector.id === connectorId) ?? null;
  }
  async function enabledConnector(connectorId: string): Promise<Connector> {
    const connector = await connectorOf(connectorId);
    if (!connector) throw new EncounterReviewRequestError("There is no such record connector.");
    if (!connector.enabled) throw new EncounterReviewRequestError(REVOKED);
    if (await options.isOffline?.()) throw new EncounterReviewRequestError(OFFLINE);
    return connector;
  }
  const clientFor = (connector: Connector, signal: AbortSignal) =>
    createFhirReadClient({ baseUrl: connector.baseUrl, fetch: options.fetch, signal, ...(options.requestTimeoutMs ? { timeoutMs: options.requestTimeoutMs } : {}) });
  function abortRunsOf(connectorId: string) {
    for (const run of runs.values()) if (run.connectorId === connectorId) run.controller.abort("revoked");
  }

  // ----- review files
  const read = async (path: string): Promise<EncounterReviewFile | null> => {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new EncounterReviewRequestError("This review's file is damaged; it was kept as it is.");
    }
    const parsed = reviewFileSchema.safeParse(raw);
    if (!parsed.success) throw new EncounterReviewRequestError("This review's file is damaged; it was kept as it is.");
    return parsed.data;
  };
  const write = (path: string, file: EncounterReviewFile) => atomicWritePrivateTextFile(path, `${JSON.stringify(reviewFileSchema.parse(file), null, 2)}\n`);
  async function owned(ref: EncounterReviewRef): Promise<EncounterReviewFile> {
    const scope = scopeOf(ref);
    const file = await read(pathOf(ref.reviewId));
    if (!file || file.workspaceKey !== scope.workspaceKey) throw new EncounterReviewRequestError(NOT_FOUND);
    return recoverInterrupted(file);
  }
  /** A review left running by an earlier Host process never finishes; it is recorded as failed. */
  async function recoverInterrupted(file: EncounterReviewFile): Promise<EncounterReviewFile> {
    if (file.status !== "running" || runs.has(file.id)) return file;
    return change(file.id, file.workspaceKey, (current) =>
      current.status === "running" && !runs.has(current.id) ? { ...current, status: "failed", failure: "The review was interrupted before it finished.", findings: [] } : current,
    );
  }
  async function change(reviewId: string, workspaceKey: string, edit: (file: EncounterReviewFile) => EncounterReviewFile | Promise<EncounterReviewFile>): Promise<EncounterReviewFile> {
    const path = pathOf(reviewId);
    return withFileLock(path, async () => {
      const current = await read(path);
      if (!current || current.workspaceKey !== workspaceKey) throw new EncounterReviewRequestError(NOT_FOUND);
      const next = await edit(current);
      const stamped = { ...next, updatedAt: Math.max(now(), current.updatedAt + 1) };
      await write(path, stamped);
      return stamped;
    });
  }
  async function projectReviews(workspaceKey: string): Promise<{ reviews: EncounterReviewFile[]; damaged: number }> {
    let names: string[] = [];
    try {
      names = (await readdir(directory())).filter((name) => /^review-[0-9a-f]{16}\.json$/u.test(name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const reviews: EncounterReviewFile[] = [];
    let damaged = 0;
    for (const name of names) {
      try {
        const file = await read(join(directory(), name));
        if (file && file.workspaceKey === workspaceKey) reviews.push(await recoverInterrupted(file));
      } catch {
        damaged += 1;
      }
    }
    return { reviews: reviews.sort((left, right) => right.createdAt - left.createdAt), damaged };
  }

  async function viewOf(file: EncounterReviewFile): Promise<EncounterReviewView> {
    const connector = await connectorOf(file.connector.id).catch(() => null);
    const access = connector?.enabled ? "enabled" : "revoked";
    const review =
      access === "enabled"
        ? file
        : { ...file, findings: file.findings.map((finding) => ({ ...finding, evidence: finding.evidence.map((entry) => ({ ...entry, text: null })) })) };
    const complete = file.status === "complete";
    return {
      review,
      access,
      ...(complete ? { outcome: reviewOutcome(file.findings), outcomeSentence: reviewOutcomeSentence(file.findings) } : {}),
      current: currentDecisions(file.decisions),
      actionable: complete && !file.quarantine && access === "enabled",
      notice: ADVISORY_NOTICE,
    };
  }

  async function loadGuideline(workspacePath: string, path: string): Promise<{ guideline: GuidelineFile; sha256: string }> {
    const file = await readProjectFile(workspacePath, path);
    if (!file) throw new EncounterReviewRequestError("Choose a guideline JSON file inside this project (at most 2 MiB).");
    return { guideline: parseGuideline(file.text), sha256: file.sha256 };
  }

  /** The record's current versions for a stored review (versions only, with the review's own codes). */
  async function currentParts(file: EncounterReviewFile, connector: Connector): Promise<string[]> {
    return readRevisionParts(clientFor(connector, AbortSignal.timeout(MAX_WAIT_MS * 2)), connector.baseUrl, {
      patientId: idOf(file.patient.reference),
      encounterId: idOf(file.encounter.reference),
      noteRefs: file.noteRefs,
      codes: file.guideline.codes,
    });
  }

  async function execute(reviewId: string, scope: { workspaceKey: string; workspacePath: string }, connector: Connector, guideline: GuidelineFile, signal: AbortSignal): Promise<void> {
    const settle = (edit: (file: EncounterReviewFile) => EncounterReviewFile) => change(reviewId, scope.workspaceKey, edit).catch(() => undefined);
    try {
      const initial = await read(pathOf(reviewId));
      if (!initial) return;
      const client = clientFor(connector, signal);
      const input = { patientId: idOf(initial.patient.reference), encounterId: idOf(initial.encounter.reference), noteRefs: initial.noteRefs, codes: initial.guideline.codes };
      const read1 = await readSnapshot(client, connector.baseUrl, input);
      const checkpoint = guideline.checkpoints.find((entry) => entry.id === initial.guideline.checkpointId)!;
      if (checkpoint.noteStatuses) {
        for (const note of read1.noteStatuses) {
          if (!note.status || !checkpoint.noteStatuses.includes(note.status as never)) {
            throw new EncounterReviewRequestError(`Checkpoint ${checkpoint.title} reviews ${checkpoint.noteStatuses.join(" or ")} notes; ${note.reference} is ${note.status ?? "without a status"}.`);
          }
        }
      }
      await options.hooks?.afterRead?.(reviewId, signal);
      if (signal.aborted) throw signal.reason;
      const findings = reviewEncounter(read1.snapshot, guideline, checkpoint.id);
      // Re-read the versions: a change while the review ran quarantines its result.
      const read2 = await readRevisionParts(client, connector.baseUrl, input);
      if (signal.aborted) throw signal.reason;
      const parts = [...read1.parts, guidelinePart(initial)].sort();
      const key = revisionKeyOf(parts);
      const changed = revisionDifference(read1.parts, read2);
      const others = changed.length ? [] : (await projectReviews(scope.workspaceKey)).reviews;
      const original = others.find(
        (other) =>
          other.id !== reviewId &&
          other.status === "complete" &&
          !other.quarantine &&
          other.revision?.key === key &&
          other.connector.id === initial.connector.id &&
          other.guideline.checkpointId === initial.guideline.checkpointId,
      );
      await change(reviewId, scope.workspaceKey, (file) => {
        if (file.status !== "running") return file;
        const at = now();
        const quarantine: EncounterReviewFile["quarantine"] = changed.length
          ? { reason: "concurrent-edit", detail: changed.join("; "), at }
          : original
            ? { reason: "duplicate", detail: `Same revision, guideline and checkpoint as the review of ${new Date(original.createdAt).toISOString()}.`, at, duplicateOf: original.id }
            : undefined;
        return {
          ...file,
          status: "complete",
          // Only the reference and display name are kept (no birth date or other identifiers).
          patient: { reference: read1.snapshot.patient.reference, ...(read1.snapshot.patient.display ? { display: read1.snapshot.patient.display } : {}) },
          encounter: read1.snapshot.encounter,
          revision: { key, parts },
          excluded: read1.excluded,
          findings,
          ...(quarantine ? { quarantine } : {}),
        };
      });
    } catch (error) {
      const reason = signal.aborted ? String(signal.reason) : null;
      await settle((file) =>
        file.status !== "running"
          ? file
          : reason === "cancelled"
            ? { ...file, status: "cancelled", findings: [] }
            : reason === "revoked"
              ? { ...file, status: "revoked", failure: REVOKED, findings: [] }
              : { ...file, status: "failed", failure: failureText(error), findings: [] },
      );
    }
  }

  async function quarantine(file: EncounterReviewFile, reason: QuarantineReason, detail: string): Promise<EncounterReviewFile> {
    const at = now();
    return change(file.id, file.workspaceKey, (current) => ({
      ...current,
      ...(current.quarantine ? {} : { quarantine: { reason, detail, at } }),
      lastCheck: { at, result: "changed", detail },
    }));
  }

  /** Compares the stored revision with the server and the guideline file; quarantines on change. */
  async function verifyRevision(file: EncounterReviewFile, scope: { workspacePath: string }): Promise<{ file: EncounterReviewFile; state: "current" | "changed" | "unreachable"; detail?: string }> {
    const connector = await enabledConnector(file.connector.id);
    let parts: string[];
    try {
      parts = await currentParts(file, connector);
    } catch (error) {
      if (error instanceof FhirReadError && error.kind === "unreachable") {
        const at = now();
        const next = await change(file.id, file.workspaceKey, (current) => ({ ...current, lastCheck: { at, result: "unreachable", detail: error.message } }));
        return { file: next, state: "unreachable", detail: error.message };
      }
      // A selected note or the encounter is gone or no longer belongs to the patient.
      const detail = failureText(error);
      return { file: await quarantine(file, "stale", detail), state: "changed", detail };
    }
    const changes = revisionDifference(recordParts(file.revision?.parts ?? []), parts);
    if (changes.length) {
      const detail = changes.join("; ");
      return { file: await quarantine(file, "stale", detail), state: "changed", detail };
    }
    const guidelineNow = await readProjectFile(scope.workspacePath, file.guideline.path);
    if (guidelineNow?.sha256 !== file.guideline.sha256) {
      const detail = `${file.guideline.path} ${guidelineNow ? "changed" : "is missing"} after this review.`;
      return { file: await quarantine(file, "guideline-changed", detail), state: "changed", detail };
    }
    const at = now();
    const next = await change(file.id, file.workspaceKey, (current) => ({ ...current, lastCheck: { at, result: "current" } }));
    return { file: next, state: "current" };
  }

  const service: IEncounterReviewService = {
    async listConnectors() {
      return connectorViews(await readConnectors());
    },
    async addConnector(input) {
      const title = titleSchema.safeParse(input.title);
      if (!title.success) throw new EncounterReviewRequestError("Name the record connector.");
      let baseUrl: string;
      try {
        baseUrl = normalizeFhirBaseUrl(input.baseUrl);
      } catch (error) {
        throw new EncounterReviewRequestError(failureText(error));
      }
      const next = await changeConnectors((file) => {
        if (file.connectors.length >= ENCOUNTER_MAX_CONNECTORS) throw new EncounterReviewRequestError(`At most ${ENCOUNTER_MAX_CONNECTORS} record connectors.`);
        if (file.connectors.some((connector) => connector.baseUrl === baseUrl)) throw new EncounterReviewRequestError("That record server is already a connector.");
        const at = now();
        return { ...file, connectors: [...file.connectors, { id: `fhir-${randomBytes(6).toString("hex")}`, title: title.data, baseUrl, enabled: true, addedAt: at, changedAt: at }] };
      });
      return connectorViews(next);
    },
    async setConnectorEnabled(input) {
      const next = await changeConnectors((file) => {
        if (!file.connectors.some((connector) => connector.id === input.connectorId)) throw new EncounterReviewRequestError("There is no such record connector.");
        return { ...file, connectors: file.connectors.map((connector) => (connector.id === input.connectorId ? { ...connector, enabled: input.enabled === true, changedAt: now() } : connector)) };
      });
      if (input.enabled !== true) abortRunsOf(input.connectorId);
      return connectorViews(next);
    },
    async removeConnector(input) {
      const next = await changeConnectors((file) => ({ ...file, connectors: file.connectors.filter((connector) => connector.id !== input.connectorId) }));
      abortRunsOf(input.connectorId);
      return connectorViews(next);
    },
    async loadEncounter(input) {
      const connector = await enabledConnector(input.connectorId);
      const patientId = fhirId(input.patientId, "patient");
      const encounterId = fhirId(input.encounterId, "encounter");
      const controller = new AbortController();
      const client = clientFor(connector, controller.signal);
      try {
        const header = await readEncounterHeader(client, connector.baseUrl, patientId, encounterId);
        const listed = await listEncounterNotes(client, connector.baseUrl, header);
        const period = header.encounter.period as { start?: string; end?: string } | undefined;
        return {
          connectorId: connector.id,
          patient: patientSummary(header),
          encounter: {
            reference: header.encounterRef,
            versionId: versionOf(header.encounter),
            ...(period?.start ? { start: period.start } : {}),
            ...(period?.end ? { end: period.end } : {}),
            ...(typeof header.encounter.status === "string" ? { status: header.encounter.status } : {}),
          },
          notes: listed.notes.map((note) => {
            const status = noteStatus(note);
            const date = noteDate(note);
            return { reference: `${note.resourceType}/${note.id}`, versionId: versionOf(note), title: noteTitle(note), ...(status ? { docStatus: status } : {}), ...(date ? { date } : {}) };
          }),
          excluded: listed.excluded,
        };
      } catch (error) {
        throw new EncounterReviewRequestError(failureText(error));
      }
    },
    async describeGuideline(ref) {
      const scope = scopeOf(ref);
      let loaded: { guideline: GuidelineFile; sha256: string };
      try {
        loaded = await loadGuideline(scope.workspacePath, ref.path);
      } catch (error) {
        throw new EncounterReviewRequestError(failureText(error));
      }
      const { guideline } = loaded;
      return {
        path: ref.path,
        id: guideline.id,
        version: guideline.version,
        title: guideline.title,
        citation: guideline.citation,
        checkpoints: guideline.checkpoints.map((checkpoint) => ({
          id: checkpoint.id,
          title: checkpoint.title,
          ...(checkpoint.noteStatuses ? { noteStatuses: [...checkpoint.noteStatuses] } : {}),
          rules: guideline.rules.filter((rule) => rule.checkpoints.includes(checkpoint.id)).length,
        })),
      };
    },
    async listReviews(ref) {
      const scope = scopeOf(ref);
      const { reviews, damaged } = await projectReviews(scope.workspaceKey);
      return {
        damaged,
        reviews: reviews.map(
          (file): EncounterReviewSummary => ({
            id: file.id,
            createdAt: file.createdAt,
            patient: file.patient,
            encounter: { reference: file.encounter.reference, ...(file.encounter.start ? { start: file.encounter.start } : {}) },
            guideline: { id: file.guideline.id, version: file.guideline.version, checkpointTitle: file.guideline.checkpointTitle },
            status: file.status,
            ...(file.quarantine ? { quarantine: file.quarantine.reason } : {}),
            ...(file.status === "complete" ? { outcome: reviewOutcome(file.findings) } : {}),
            concerns: file.findings.filter((finding) => finding.outcome === "concern").length,
          }),
        ),
      };
    },
    async getReview(ref) {
      const file = await owned(ref);
      const run = runs.get(file.id);
      if (run && ref.waitMs && ref.waitMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([run.done, new Promise((resolve) => (timer = setTimeout(resolve, Math.min(ref.waitMs!, MAX_WAIT_MS))))]);
        clearTimeout(timer);
        return viewOf(await owned(ref));
      }
      return viewOf(file);
    },
    async startReview(input) {
      const scope = scopeOf(input);
      const connector = await enabledConnector(input.connectorId);
      const patientId = fhirId(input.patientId, "patient");
      const encounterId = fhirId(input.encounterId, "encounter");
      const noteRefs = [...new Set(Array.isArray(input.noteRefs) ? input.noteRefs : [])];
      if (!noteRefs.length) throw new EncounterReviewRequestError("Select at least one note of this encounter to review.");
      if (noteRefs.length > ENCOUNTER_MAX_NOTES) throw new EncounterReviewRequestError(`Select at most ${ENCOUNTER_MAX_NOTES} notes.`);
      if (!noteRefs.every((ref) => typeof ref === "string" && /^(DocumentReference|Composition)\/[A-Za-z0-9\-.]{1,64}$/u.test(ref))) {
        throw new EncounterReviewRequestError("Notes are DocumentReference or Composition references.");
      }
      let loaded: { guideline: GuidelineFile; sha256: string };
      try {
        loaded = await loadGuideline(scope.workspacePath, input.guidelinePath);
      } catch (error) {
        throw new EncounterReviewRequestError(failureText(error));
      }
      const checkpoint = loaded.guideline.checkpoints.find((entry) => entry.id === input.checkpointId);
      if (!checkpoint) throw new EncounterReviewRequestError("Choose one of the guideline's checkpoints.");
      const encounterKey = `${connector.id}|${patientId}|${encounterId}`;
      if ([...runs.values()].some((run) => run.encounterKey === encounterKey)) throw new EncounterReviewRequestError("A review of this encounter is already running.");
      // Reserved synchronously after the check, so a concurrent start for the same encounter is refused.
      const reviewId = `review-${randomBytes(8).toString("hex")}`;
      const controller = new AbortController();
      let release!: () => void;
      const done = new Promise<void>((resolve) => (release = resolve));
      runs.set(reviewId, { controller, connectorId: connector.id, encounterKey, done });
      const unreserve = () => {
        runs.delete(reviewId);
        release();
      };
      try {
        if ((await projectReviews(scope.workspaceKey)).reviews.length >= ENCOUNTER_MAX_REVIEWS) throw new EncounterReviewRequestError(`A project keeps at most ${ENCOUNTER_MAX_REVIEWS} encounter reviews; delete older ones first.`);
      } catch (error) {
        unreserve();
        throw error;
      }
      const at = now();
      const file: EncounterReviewFile = {
        format: ENCOUNTER_REVIEW_FORMAT,
        id: reviewId,
        workspaceKey: scope.workspaceKey,
        createdAt: at,
        updatedAt: at,
        connector: { id: connector.id, title: connector.title, baseUrl: connector.baseUrl },
        patient: { reference: `Patient/${patientId}` },
        encounter: { reference: `Encounter/${encounterId}` },
        noteRefs,
        guideline: {
          path: input.guidelinePath,
          sha256: loaded.sha256,
          id: loaded.guideline.id,
          version: loaded.guideline.version,
          title: loaded.guideline.title,
          citation: loaded.guideline.citation,
          checkpointId: checkpoint.id,
          checkpointTitle: checkpoint.title,
          codes: observationCodesAtCheckpoint(loaded.guideline, checkpoint.id),
        },
        status: "running",
        excluded: [],
        findings: [],
        decisions: [],
      };
      const path = pathOf(file.id);
      try {
        await withFileLock(path, () => write(path, file));
      } catch (error) {
        unreserve();
        throw error;
      }
      void execute(file.id, scope, connector, loaded.guideline, controller.signal).finally(unreserve);
      return { reviewId: file.id };
    },
    async cancelReview(ref) {
      const file = await owned(ref);
      const run = runs.get(file.id);
      if (!run) throw new EncounterReviewRequestError("This review is not running.");
      run.controller.abort("cancelled");
      await run.done;
      return viewOf(await owned(ref));
    },
    async checkRevision(ref) {
      const scope = scopeOf(ref);
      const file = await owned(ref);
      if (file.status !== "complete" || !file.revision) throw new EncounterReviewRequestError("Only a complete review has a revision to check.");
      return viewOf((await verifyRevision(file, scope)).file);
    },
    async decideFinding(ref) {
      const scope = scopeOf(ref);
      const file = await owned(ref);
      if (!DECISION_ACTIONS.includes(ref.action)) throw new EncounterReviewRequestError("Acknowledge, correct or dismiss the finding.");
      const finding = file.findings.find((entry) => entry.id === ref.findingId);
      if (!finding) throw new EncounterReviewRequestError("This review has no such finding.");
      if (file.status !== "complete" || !file.revision) throw new EncounterReviewRequestError("Only a complete review's findings can be decided.");
      if (file.quarantine) throw new EncounterReviewRequestError(`This review is quarantined (${file.quarantine.reason}); its findings cannot be decided.`);
      const text = typeof ref.text === "string" ? ref.text.trim() : "";
      if (ref.action === "correct" && !text) throw new EncounterReviewRequestError("Write the correction.");
      if (ref.action === "dismiss" && !text) throw new EncounterReviewRequestError("Give a reason for dismissing the finding.");
      if (text.length > ENCOUNTER_DECISION_TEXT_MAX_CHARS) throw new EncounterReviewRequestError(`Keep the text under ${ENCOUNTER_DECISION_TEXT_MAX_CHARS} characters.`);
      if (ref.revisionKey !== file.revision.key) throw new EncounterReviewRequestError("This finding was shown for another revision of the encounter; reload the review.");
      if (file.decisions.length >= ENCOUNTER_MAX_DECISIONS) throw new EncounterReviewRequestError(`A review keeps at most ${ENCOUNTER_MAX_DECISIONS} decisions.`);
      const verified = await verifyRevision(file, scope);
      if (verified.state === "unreachable") throw new EncounterReviewRequestError("Could not confirm the encounter revision; the decision was not recorded.");
      if (verified.state === "changed") throw new EncounterReviewRequestError(`The record changed (${verified.detail}); the review was quarantined and the decision was not recorded.`);
      const next = await change(file.id, file.workspaceKey, (current) => {
        if (current.quarantine || current.revision?.key !== ref.revisionKey) throw new EncounterReviewRequestError("The review changed; reload it.");
        return {
          ...current,
          decisions: [...current.decisions, { id: `d-${randomBytes(4).toString("hex")}`, findingId: finding.id, action: ref.action, ...(text ? { text } : {}), revisionKey: ref.revisionKey, at: now() }],
        };
      });
      return viewOf(next);
    },
    async deleteReview(ref) {
      const file = await owned(ref);
      runs.get(file.id)?.controller.abort("cancelled");
      await runs.get(file.id)?.done;
      const path = pathOf(file.id);
      await withFileLock(path, () => rm(path, { force: true }));
      return { deleted: true };
    },
  };
  return service;
}
