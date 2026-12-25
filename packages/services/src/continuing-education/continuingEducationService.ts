// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The Local Host owns the continuing-education records (specs/continuing-education-records.md):
// one private file `{dataRoot}/continuing-education/records.json`, changed under its lock and
// written atomically. Provider calls happen outside the lock; their answers are applied only if the
// record is still waiting for the same submission, so a stale answer never overwrites newer state.
// Nothing retries on its own and no call accepts a credit amount: credits come only from a receipt
// whose signature matches the key pinned for that provider.
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  buildHandoffPayload,
  confirmCreditFromReceipt,
  ContinuingEducationError,
  createContinuingEducationRecord,
  creditStatusAt,
  editRecord,
  exportContinuingEducationRecord,
  findPatientIdentifiers,
  recordSubmission,
  revokeCredit,
  type ContinuingEducationEvidence,
  type ContinuingEducationHandoffPayload,
  type ContinuingEducationRecord,
} from "@orvlet/shared/continuing-education-records";
import {
  acknowledgeSubmission,
  cancelPendingSubmission,
  continuingEducationStoreSchema,
  domainProvider,
  emptyContinuingEducationStore,
  noteSubmissionAttemptFailed,
  openSubmission,
  rejectSubmission,
  type ContinuingEducationStore,
  type ContinuingEducationStoredProvider,
} from "@orvlet/shared/continuing-education-store";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import type {
  ContinuingEducationProviderView,
  ContinuingEducationRecordView,
  ContinuingEducationRefreshResult,
  ContinuingEducationSendResult,
  IContinuingEducationService,
} from "./continuingEducation.js";
import { CONTINUING_EDUCATION_ADAPTERS, verifyProviderSignature, type ContinuingEducationProviderAdapter } from "./providerAdapters.js";

const text = (max: number) => z.string().trim().min(1).max(max);
const idParam = z.string().min(1).max(200);
const createParams = z.object({ question: text(4000), learningActivity: text(4000) }).strict();
const editParams = z.object({ recordId: idParam, question: text(4000).optional(), learningActivity: text(4000).optional() }).strict();
const evidenceParams = z
  .object({
    recordId: idParam,
    evidence: z
      .object({
        id: idParam.optional(),
        label: text(500),
        note: z.string().max(8000).optional(),
        sourceRevision: text(200),
        approvedForSubmission: z.boolean(),
        containsPatientInformation: z.boolean(),
      })
      .strict(),
  })
  .strict();
const exportParams = z.object({ recordId: idParam, evidenceIds: z.array(idParam).max(500) }).strict();
const providerParams = z.object({ baseUrl: z.string().min(1).max(500) }).strict();
const previewParams = z.object({ recordId: idParam, providerId: idParam }).strict();
const submitParams = z.object({ recordId: idParam, providerId: idParam, reviewedDigest: z.string().min(1).max(200) }).strict();
const recordParams = z.object({ recordId: idParam }).strict();

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`Invalid request: ${parsed.error.issues[0]?.message ?? "unknown"}`);
  return parsed.data;
}

export function createContinuingEducationService(options: {
  dataRoot: () => string;
  now?: () => number;
  adapters?: readonly ContinuingEducationProviderAdapter[];
}): IContinuingEducationService {
  const nowIso = () => new Date((options.now ?? Date.now)()).toISOString();
  const adapters = options.adapters ?? CONTINUING_EDUCATION_ADAPTERS;
  const path = () => join(options.dataRoot(), "continuing-education", "records.json");
  /** Dedupe keys with a provider request in flight in this process. */
  const sending = new Set<string>();

  const read = async (): Promise<ContinuingEducationStore> => {
    let raw: string;
    try {
      raw = await readFile(path(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyContinuingEducationStore();
      throw error;
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      json = null;
    }
    const parsed = continuingEducationStoreSchema.safeParse(json);
    // A damaged file fails closed and is never overwritten.
    if (!parsed.success) throw new Error("The continuing-education records file on this Mac is damaged; Orvlet will not overwrite it.");
    return parsed.data;
  };
  const write = (store: ContinuingEducationStore) =>
    atomicWritePrivateTextFile(path(), `${JSON.stringify(continuingEducationStoreSchema.parse(store), null, 2)}\n`);
  const change = <T>(edit: (store: ContinuingEducationStore) => { store: ContinuingEducationStore; result: T }): Promise<T> =>
    withFileLock(path(), async () => {
      const current = await read();
      const { store, result } = edit(current);
      if (store !== current) await write(store);
      return result;
    });

  const adapterOf = (provider: ContinuingEducationStoredProvider) => {
    const adapter = adapters.find((entry) => entry.kind === provider.adapter);
    if (!adapter) throw new ContinuingEducationError("provider_unsupported", `No adapter is installed for provider ${provider.name}.`);
    return adapter;
  };
  const providerView = (provider: ContinuingEducationStoredProvider): ContinuingEducationProviderView => ({
    id: provider.id,
    name: provider.name,
    adapter: provider.adapter,
    adapterLabel: adapters.find((entry) => entry.kind === provider.adapter)?.label ?? "No adapter installed",
    baseUrl: provider.baseUrl,
    accredited: false,
    testOnly: provider.testOnly,
    keyFingerprint: createHash("sha256").update(Buffer.from(provider.publicKey, "base64")).digest("hex").slice(0, 16),
    addedAt: provider.addedAt,
  });
  const recordView = (store: ContinuingEducationStore, record: ContinuingEducationRecord): ContinuingEducationRecordView => {
    const provider = record.provider ? store.providers.find((entry) => entry.id === record.provider!.id) : undefined;
    return {
      record,
      creditStatus: creditStatusAt(record, nowIso()),
      textFlags: [...new Set([...findPatientIdentifiers(record.question), ...findPatientIdentifiers(record.learningActivity)])],
      providerName: provider?.name ?? record.provider?.name ?? null,
      testOnlyProvider: provider?.testOnly ?? record.provider?.testOnly ?? false,
    };
  };
  const findRecord = (store: ContinuingEducationStore, recordId: string) => {
    const record = store.records.find((entry) => entry.id === recordId);
    if (!record) throw new ContinuingEducationError("not_found", "That record does not exist on this Mac.");
    return record;
  };
  const findProvider = (store: ContinuingEducationStore, providerId: string) => {
    const provider = store.providers.find((entry) => entry.id === providerId);
    if (!provider) throw new ContinuingEducationError("provider_unsupported", "That provider is not set up on this Mac.");
    return provider;
  };
  const replace = (store: ContinuingEducationStore, record: ContinuingEducationRecord): ContinuingEducationStore => ({
    ...store,
    records: store.records.map((entry) => (entry.id === record.id ? record : entry)),
  });

  /** Steps 2 and 3 of "Submission state machine": one provider request, then apply its answer if still current. */
  const send = async (recordId: string, dedupeKey: string): Promise<ContinuingEducationSendResult> => {
    if (sending.has(dedupeKey)) throw new ContinuingEducationError("invalid_transition", "This submission is already being sent.");
    sending.add(dedupeKey);
    try {
      const { provider, payload } = await withFileLock(path(), async () => {
        const store = await read();
        const record = findRecord(store, recordId);
        const open = openSubmission(record);
        if (record.state !== "pending" || open?.dedupeKey !== dedupeKey || !open.payload) {
          throw new ContinuingEducationError("invalid_transition", "This record is not waiting to be sent.");
        }
        return { provider: findProvider(store, open.providerId), payload: open.payload };
      });
      const outcome = await adapterOf(provider).submit(provider, payload);
      return await change<ContinuingEducationSendResult>((store) => {
        const record = findRecord(store, recordId);
        if (record.state !== "pending" || openSubmission(record)?.dedupeKey !== dedupeKey) {
          // Cancelled or changed meanwhile: the answer is stale and is not applied.
          return { store, result: { record: recordView(store, record), outcome: record.state === "rejected" ? "rejected" : record.state === "pending" ? "pending" : "submitted", message: "The record changed while the provider answered; that answer was not applied." } };
        }
        const now = nowIso();
        let next: ContinuingEducationRecord;
        let result: Omit<ContinuingEducationSendResult, "record">;
        if (outcome.kind === "acknowledged") {
          next = acknowledgeSubmission(record, dedupeKey, outcome.submissionId, now);
          result = {
            outcome: "submitted",
            message: outcome.duplicate ? "The provider already had this submission; it was acknowledged once." : "The provider acknowledged the submission. Credits appear only when it sends a signed receipt.",
          };
        } else if (outcome.kind === "rejected") {
          next = rejectSubmission(record, dedupeKey, outcome.reason, now);
          result = { outcome: "rejected", message: `The provider rejected the submission: ${outcome.reason}` };
        } else {
          next = noteSubmissionAttemptFailed(record, dedupeKey, outcome.error, now);
          result = { outcome: "pending", message: `${outcome.error} The submission stays queued on this Mac until you retry.` };
        }
        const updated = replace(store, next);
        return { store: updated, result: { ...result, record: recordView(updated, next) } };
      });
    } finally {
      sending.delete(dedupeKey);
    }
  };

  const service: IContinuingEducationService = {
    getState: async () => {
      const store = await read();
      return {
        records: [...store.records].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).map((record) => recordView(store, record)),
        providers: store.providers.map(providerView),
        adapters: adapters.map(({ kind, label, testOnly }) => ({ kind, label, testOnly })),
        now: nowIso(),
      };
    },

    createRecord: (params) => {
      const input = parse(createParams, params);
      return change((store) => {
        const record = createContinuingEducationRecord({ id: randomUUID(), question: input.question, learningActivity: input.learningActivity, now: nowIso() });
        const next = { ...store, records: [...store.records, record] };
        return { store: next, result: recordView(next, record) };
      });
    },

    editRecord: (params) => {
      const input = parse(editParams, params);
      return change((store) => {
        const record = editRecord(findRecord(store, input.recordId), { question: input.question, learningActivity: input.learningActivity }, nowIso());
        const next = replace(store, record);
        return { store: next, result: recordView(next, record) };
      });
    },

    saveEvidence: (params) => {
      const input = parse(evidenceParams, params);
      return change((store) => {
        const record = findRecord(store, input.recordId);
        const flags = [...new Set([...findPatientIdentifiers(input.evidence.label), ...findPatientIdentifiers(input.evidence.note ?? "")])];
        const containsPatientInformation = input.evidence.containsPatientInformation || flags.length > 0;
        const id = input.evidence.id ?? `ev-${record.evidence.length + 1}-${randomUUID().slice(0, 8)}`;
        if (input.evidence.id && !record.evidence.some((item) => item.id === id)) throw new ContinuingEducationError("not_found", "That evidence item does not exist.");
        const item: ContinuingEducationEvidence = {
          id,
          label: input.evidence.label,
          ...(input.evidence.note?.trim() ? { note: input.evidence.note } : {}),
          sourceRevision: input.evidence.sourceRevision,
          // Patient information is never selected for submission and never authorized to leave this Mac.
          approvedForSubmission: input.evidence.approvedForSubmission && !containsPatientInformation,
          containsPatientInformation,
          authorizedForExternalSubmission: false,
        };
        const evidence = input.evidence.id ? record.evidence.map((entry) => (entry.id === id ? item : entry)) : [...record.evidence, item];
        const edited = editRecord(record, { evidence }, nowIso());
        const next = replace(store, edited);
        return { store: next, result: { record: recordView(next, edited), flags } };
      });
    },

    exportRecord: async (params) => {
      const input = parse(exportParams, params);
      const store = await read();
      const record = findRecord(store, input.recordId);
      const document = exportContinuingEducationRecord(record, { evidenceIds: input.evidenceIds });
      const slug = record.question.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "").slice(0, 40) || "record";
      return {
        fileName: `continuing-education-${slug}-${nowIso().slice(0, 10)}.json`,
        text: `${JSON.stringify(document, null, 2)}\n`,
        omittedEvidenceCount: document.omittedEvidenceCount,
      };
    },

    addProvider: async (params) => {
      const input = parse(providerParams, params);
      const adapter = adapters[0];
      if (!adapter) throw new ContinuingEducationError("provider_unsupported", "No provider adapter is installed.");
      const described = await adapter.describe(input.baseUrl);
      const baseUrl = new URL(input.baseUrl).origin;
      return change((store) => {
        const existing = store.providers.find((entry) => entry.id === described.id);
        if (existing) {
          // A pinned key is never replaced silently: a different key is a different provider.
          if (existing.publicKey !== described.publicKey) {
            throw new ContinuingEducationError("provider_unsupported", `Provider ${described.name} now presents a different signing key; it was not changed.`);
          }
          return { store, result: providerView(existing) };
        }
        const provider: ContinuingEducationStoredProvider = {
          id: described.id,
          name: described.name,
          adapter: adapter.kind,
          baseUrl,
          publicKey: described.publicKey,
          accredited: false,
          testOnly: adapter.testOnly,
          addedAt: nowIso(),
        };
        return { store: { ...store, providers: [...store.providers, provider] }, result: providerView(provider) };
      });
    },

    previewSubmission: async (params) => {
      const input = parse(previewParams, params);
      const store = await read();
      const payload: ContinuingEducationHandoffPayload = buildHandoffPayload(findRecord(store, input.recordId), domainProvider(findProvider(store, input.providerId)));
      return { payload };
    },

    submit: async (params) => {
      const input = parse(submitParams, params);
      const dedupeKey = await change((store) => {
        const record = findRecord(store, input.recordId);
        const provider = findProvider(store, input.providerId);
        const payload = buildHandoffPayload(record, domainProvider(provider));
        if (payload.digest !== input.reviewedDigest) {
          throw new ContinuingEducationError("stale_review", "The record changed after you reviewed the payload. Review it again before sending.");
        }
        const queued = recordSubmission(record, payload, nowIso(), { provider: domainProvider(provider), status: "pending" });
        return { store: replace(store, queued), result: payload.dedupeKey };
      });
      return send(input.recordId, dedupeKey);
    },

    retryPending: async (params) => {
      const input = parse(recordParams, params);
      const store = await read();
      const open = openSubmission(findRecord(store, input.recordId));
      if (!open || open.status !== "pending") throw new ContinuingEducationError("invalid_transition", "This record has no queued submission.");
      return send(input.recordId, open.dedupeKey);
    },

    cancelPending: (params) => {
      const input = parse(recordParams, params);
      return change((store) => {
        const record = findRecord(store, input.recordId);
        const open = openSubmission(record);
        if (open && sending.has(open.dedupeKey)) throw new ContinuingEducationError("invalid_transition", "The submission is being sent right now; wait for the answer.");
        const next = cancelPendingSubmission(record, nowIso());
        const updated = replace(store, next);
        return { store: updated, result: recordView(updated, next) };
      });
    },

    refreshStatus: async (params) => {
      const input = parse(recordParams, params);
      const before = await read();
      const record = findRecord(before, input.recordId);
      const submission =
        record.state === "submitted"
          ? openSubmission(record)
          : record.state === "confirmed"
            ? (record.submissions.find((entry) => entry.receiptId === record.credit?.receiptId) ?? null)
            : null;
      if (!submission) return { record: recordView(before, record), outcome: "unchanged", message: "There is nothing to check with the provider for this record." };
      const provider = findProvider(before, submission.providerId);
      const answer = await adapterOf(provider).status(provider, submission.dedupeKey);
      if (answer.kind === "unreachable") return { record: recordView(before, record), outcome: "unreachable", message: `${answer.error} Nothing changed.` };
      if (answer.kind === "unknown") return { record: recordView(before, record), outcome: "unchanged", message: "The provider does not know this submission yet." };
      const status = answer.status;
      return change<ContinuingEducationRefreshResult>((store) => {
        let current = findRecord(store, input.recordId);
        const unchanged = (outcome: ContinuingEducationRefreshResult["outcome"], message: string) => ({ store, result: { record: recordView(store, current), outcome, message } });
        const stillSame = current.submissions.some((entry) => entry.dedupeKey === submission.dedupeKey && entry.status !== "cancelled");
        if (!stillSame || (current.state !== "submitted" && current.state !== "confirmed")) return unchanged("unchanged", "The record changed meanwhile; the answer was not applied.");
        const now = nowIso();
        if (status.status === "received") return unchanged("unchanged", "The provider has the submission and has not decided yet.");
        if (status.status === "rejected") {
          if (current.state !== "submitted") return unchanged("unchanged", "The provider reports a rejection for a record that is already confirmed; nothing changed.");
          const next = rejectSubmission(current, submission.dedupeKey, status.reason ?? "No reason given.", now);
          const updated = replace(store, next);
          return { store: updated, result: { record: recordView(updated, next), outcome: "rejected", message: `The provider rejected the submission: ${status.reason ?? "no reason given"}.` } };
        }
        if (!status.receipt) return unchanged("refused", "The provider reported a decision without a signed receipt; no credit was recorded.");
        const receipt = status.receipt;
        const valid =
          verifyProviderSignature(provider.publicKey, receipt) &&
          receipt.body.providerId === provider.id &&
          receipt.body.dedupeKey === submission.dedupeKey &&
          receipt.body.payloadDigest === submission.payloadDigest;
        if (!valid) return unchanged("refused", "The receipt is not signed by the pinned key of this provider or does not match the submission; no credit was recorded.");
        let outcome: ContinuingEducationRefreshResult["outcome"] = "unchanged";
        if (current.state === "submitted") {
          current = confirmCreditFromReceipt(
            current,
            {
              receiptId: receipt.body.receiptId,
              providerId: receipt.body.providerId,
              dedupeKey: receipt.body.dedupeKey,
              payloadDigest: receipt.body.payloadDigest,
              creditAmount: receipt.body.creditAmount,
              creditUnit: receipt.body.creditUnit,
              expiresAt: receipt.body.expiresAt,
              authoritative: true,
              receivedAt: now,
            },
            domainProvider(provider),
          );
          outcome = "confirmed";
        }
        if (status.status === "revoked") {
          const revocation = status.revocation;
          const revocationValid =
            !!revocation &&
            verifyProviderSignature(provider.publicKey, revocation) &&
            revocation.body.providerId === provider.id &&
            revocation.body.dedupeKey === submission.dedupeKey &&
            revocation.body.receiptId === receipt.body.receiptId;
          if (!revocationValid) {
            const updated = outcome === "confirmed" ? replace(store, current) : store;
            return { store: updated, result: { record: recordView(updated, current), outcome: outcome === "confirmed" ? "confirmed" : "refused", message: "The provider reported a revocation that is not signed by its pinned key; it was not applied." } };
          }
          current = revokeCredit(current, revocation.body.revokedAt, `The provider revoked the credit: ${revocation.body.reason}`);
          outcome = "revoked";
        }
        if (outcome === "unchanged") return unchanged("unchanged", "The credit is already recorded.");
        const updated = replace(store, current);
        const credit = current.credit!;
        return {
          store: updated,
          result: {
            record: recordView(updated, current),
            outcome,
            message: outcome === "revoked" ? "The provider revoked the credit. The original credit stays in the history." : `The provider's signed receipt confirmed ${credit.amount} ${credit.unit}${provider.testOnly ? " (test credit, not accredited)" : ""}.`,
          },
        };
      });
    },
  };
  return service;
}
