// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The two projections of the per-workspace provider switch (specs/workspace-model-provider-switch.md,
// row 3182): the model picker's filtered view and the refusal used by provider request authentication.
import type { ModelSelectionView } from "@orvlet/provider";
import {
  isProviderDisabledForWorkspace,
  resolveWorkspaceProviders,
  type WorkspaceProvidersFile,
} from "@orvlet/shared/workspace-model-providers";

export function workspaceProviderSwitchRefusal(
  file: WorkspaceProvidersFile,
  workspaceKey: string,
  providerId: string,
): string | undefined {
  if (!isProviderDisabledForWorkspace(file, workspaceKey, providerId)) return undefined;
  return `The provider “${providerId}” is off for this project. Turn it on in Project settings → Providers; queued and delegated work cannot use it while it is off.`;
}

/** Removes disabled providers and a preferred selection that points at one. */
export function modelSelectionViewForWorkspace(
  view: ModelSelectionView,
  file: WorkspaceProvidersFile,
  workspaceKey: string,
): ModelSelectionView {
  const disabled = new Set(resolveWorkspaceProviders(file, workspaceKey).disabledProviders);
  return disabled.size === 0 ? view : modelSelectionViewWithoutDisabledProviders(view, disabled);
}

function modelSelectionViewWithoutDisabledProviders(
  view: ModelSelectionView,
  disabled: ReadonlySet<string>,
): ModelSelectionView {
  const { preferredSelection, ...rest } = view;
  return Object.freeze({
    ...rest,
    providers: Object.freeze(view.providers.filter((provider) => !disabled.has(provider.providerId))),
    ...(preferredSelection && !disabled.has(preferredSelection.providerId) ? { preferredSelection } : {}),
  });
}
