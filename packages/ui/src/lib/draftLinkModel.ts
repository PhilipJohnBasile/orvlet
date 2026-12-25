// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3188 (specs/orvlet-links.md, "Draft link"): the `provider` and `model` of an `orvlet://new` link choose the
// new draft's model only when they name a model the user can already select; permissions are never touched.
export interface DraftLinkModelRequest {
  workspacePath: string;
  provider?: string;
  model: string;
  at: number;
}

const EXPIRES_MS = 30_000;
let pending: DraftLinkModelRequest | null = null;

export function setPendingDraftLinkModel(request: Omit<DraftLinkModelRequest, "at">, now = Date.now()): void {
  pending = { ...request, at: now };
  // Root replaces the draft asynchronously after the link opens it; tell a draft that is already showing once that settled.
  if (typeof window !== "undefined") setTimeout(() => window.dispatchEvent(new Event(DRAFT_LINK_MODEL_EVENT)), 600);
}

export const DRAFT_LINK_MODEL_EVENT = "orvlet:draft-link-model";

/** Consumes the pending request for this workspace, or null when none is waiting (expired requests are dropped). */
export function takePendingDraftLinkModel(workspacePath: string, now = Date.now()): DraftLinkModelRequest | null {
  if (pending && now - pending.at > EXPIRES_MS) pending = null;
  if (!pending || pending.workspacePath !== workspacePath) return null;
  const taken = pending;
  pending = null;
  return taken;
}

export interface DraftLinkModelView {
  providers: ReadonlyArray<{ providerId: string; providerName?: string | null; models: ReadonlyArray<{ modelId: string }> }>;
}

/** The selectable model a link names: provider by id or display name, model by id, both case-insensitive. */
export function resolveDraftLinkModel(
  view: DraftLinkModelView,
  request: { provider?: string; model: string },
): { providerId: string; modelId: string } | null {
  const wantedProvider = request.provider?.trim().toLowerCase();
  const wantedModel = request.model.trim().toLowerCase();
  for (const provider of view.providers) {
    if (wantedProvider && provider.providerId.toLowerCase() !== wantedProvider && (provider.providerName ?? "").toLowerCase() !== wantedProvider) continue;
    const model = provider.models.find((candidate) => candidate.modelId.toLowerCase() === wantedModel);
    if (model) return { providerId: provider.providerId, modelId: model.modelId };
  }
  return null;
}
