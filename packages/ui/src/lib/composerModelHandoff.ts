// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * One-shot composer model handoff channel for Studio, Model Library and Local Models
 * (specs/studio.md, "Direct handoff to chat"; specs/orvlet-engine.md, "Use in chat handoff").
 *
 * Composer model selection keeps its single owner in the active workspace's SessionPane /
 * useDraftConfigControl. Callers queue a workspace-scoped handoff (`workspaceIdentity?.trim() || workspacePath`)
 * and navigate back to chat; the primary SessionPane consumes it once the target provider/model is
 * present in ModelSelectionView.
 */

export interface ComposerModelHandoffRequest {
  readonly workspaceKey: string;
  readonly providerId: string;
  readonly modelId: string;
  /** Human-readable model or adapter label shown in confirmation notices. */
  readonly label?: string;
  /** Optional LoRA/DoRA adapter id loaded on the local engine for this handoff. */
  readonly adapterId?: string;
  /** Optional reasoning depth / thinking level to apply together with the model switch. */
  readonly reasoningLevel?: string;
  readonly at: number;
}

export interface ComposerThoughtHandoffRequest {
  readonly workspaceKey: string;
  readonly reasoningLevel: string;
  /** Human-readable reasoning level label shown in confirmation notices. */
  readonly label?: string;
  readonly at: number;
}

export const COMPOSER_MODEL_HANDOFF_EVENT = "orvlet:composer-model-handoff";
export const COMPOSER_THOUGHT_HANDOFF_EVENT = "orvlet:composer-thought-handoff";

const HANDOFF_TTL_MS = 30_000;

let pendingHandoff: ComposerModelHandoffRequest | null = null;
let pendingThoughtHandoff: ComposerThoughtHandoffRequest | null = null;

export function composerHandoffWorkspaceKey(
  workspacePath: string | null | undefined,
  workspaceIdentity?: string | null,
): string | null {
  const key = workspaceIdentity?.trim() || workspacePath?.trim() || "";
  return key ? key : null;
}

export function requestComposerModelHandoff(
  request: Omit<ComposerModelHandoffRequest, "at">,
  now = Date.now(),
): void {
  const workspaceKey = request.workspaceKey.trim();
  const providerId = request.providerId.trim();
  const modelId = request.modelId.trim();
  if (!workspaceKey || !providerId || !modelId) return;
  pendingHandoff = {
    workspaceKey,
    providerId,
    modelId,
    ...(request.label?.trim() ? { label: request.label.trim() } : {}),
    ...(request.adapterId?.trim() ? { adapterId: request.adapterId.trim() } : {}),
    ...(request.reasoningLevel?.trim() ? { reasoningLevel: request.reasoningLevel.trim() } : {}),
    at: now,
  };
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<ComposerModelHandoffRequest>(COMPOSER_MODEL_HANDOFF_EVENT, {
        detail: pendingHandoff,
      }),
    );
  }
}

export function requestComposerThoughtHandoff(
  request: Omit<ComposerThoughtHandoffRequest, "at">,
  now = Date.now(),
): void {
  const workspaceKey = request.workspaceKey.trim();
  const reasoningLevel = request.reasoningLevel.trim();
  if (!workspaceKey || !reasoningLevel) return;
  pendingThoughtHandoff = {
    workspaceKey,
    reasoningLevel,
    ...(request.label?.trim() ? { label: request.label.trim() } : {}),
    at: now,
  };
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<ComposerThoughtHandoffRequest>(COMPOSER_THOUGHT_HANDOFF_EVENT, {
        detail: pendingThoughtHandoff,
      }),
    );
  }
}

export function peekPendingComposerModelHandoff(
  workspaceKey: string,
  now = Date.now(),
): ComposerModelHandoffRequest | null {
  if (pendingHandoff && now - pendingHandoff.at > HANDOFF_TTL_MS) {
    pendingHandoff = null;
  }
  if (!pendingHandoff || pendingHandoff.workspaceKey !== workspaceKey) {
    return null;
  }
  return pendingHandoff;
}

export function takePendingComposerModelHandoff(
  workspaceKey: string,
  now = Date.now(),
): ComposerModelHandoffRequest | null {
  const current = peekPendingComposerModelHandoff(workspaceKey, now);
  if (!current) return null;
  pendingHandoff = null;
  return current;
}

export function clearPendingComposerModelHandoff(): void {
  pendingHandoff = null;
}

export function peekPendingComposerThoughtHandoff(
  workspaceKey: string,
  now = Date.now(),
): ComposerThoughtHandoffRequest | null {
  if (pendingThoughtHandoff && now - pendingThoughtHandoff.at > HANDOFF_TTL_MS) {
    pendingThoughtHandoff = null;
  }
  if (!pendingThoughtHandoff || pendingThoughtHandoff.workspaceKey !== workspaceKey) {
    return null;
  }
  return pendingThoughtHandoff;
}

export function takePendingComposerThoughtHandoff(
  workspaceKey: string,
  now = Date.now(),
): ComposerThoughtHandoffRequest | null {
  const current = peekPendingComposerThoughtHandoff(workspaceKey, now);
  if (!current) return null;
  pendingThoughtHandoff = null;
  return current;
}

export function clearPendingComposerThoughtHandoff(): void {
  pendingThoughtHandoff = null;
}

export interface ComposerHandoffSelectionView {
  readonly providers: ReadonlyArray<{
    readonly providerId: string;
    readonly models: ReadonlyArray<{ readonly modelId: string }>;
  }>;
}

export function hasModelInSelectionView(
  view: ComposerHandoffSelectionView | null | undefined,
  providerId: string,
  modelId: string,
): boolean {
  if (!view) return false;
  const provider = view.providers.find((entry) => entry.providerId === providerId);
  if (!provider) return false;
  return provider.models.some((entry) => entry.modelId === modelId);
}
