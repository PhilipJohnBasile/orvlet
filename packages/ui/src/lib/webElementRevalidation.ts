// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3139 clause 2: a restored picked element revalidates against the live page. The composer asks
// (dashed chip while pending); the owning browser tab answers with the programmatic selector re-pick
// and settles the same-id chip through the existing add-event channel. Every silent case (no tab,
// different workspace, navigated page, gone element) keeps the chip's captured snapshot.
import { getWebElementContextWorkspaceKey } from "@/lib/webElementContext.js";

/** A restored picked element asks the owning browser tab to re-pick it against the live page. */
export const WEB_ELEMENT_CONTEXT_REVALIDATE_EVENT = "orvlet:web-element-context-revalidate";
/** How long a restored chip shows its dashed revalidation outline before keeping its snapshot. */
export const WEB_ELEMENT_CONTEXT_REVALIDATION_MS = 5_000;

/** What a restored picked element sends to ask for a live-page re-pick. */
export interface WebElementContextRevalidationRequest {
  id: string;
  selector: string;
  pageUrl: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export function isWebElementContextRevalidationRequest(
  payload: unknown,
): payload is WebElementContextRevalidationRequest {
  const candidate = payload as WebElementContextRevalidationRequest;
  return (
    typeof payload === "object" &&
    payload !== null &&
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    typeof candidate.selector === "string" &&
    candidate.selector.length > 0 &&
    typeof candidate.pageUrl === "string" &&
    candidate.pageUrl.length > 0 &&
    typeof candidate.workspacePath === "string" &&
    candidate.workspacePath.length > 0 &&
    (candidate.workspaceIdentity === undefined || typeof candidate.workspaceIdentity === "string")
  );
}

/** Asks the browser tab that owns this element to re-pick it; no listener simply means no live page. */
export function dispatchWebElementContextRevalidate(request: WebElementContextRevalidationRequest): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(WEB_ELEMENT_CONTEXT_REVALIDATE_EVENT, { detail: request }));
}

/**
 * Whether a browser tab may answer a revalidation request — same composer workspace and the same page
 * origin the element was captured on. Local files share an opaque origin, so match the document.
 * A tab that fails this rule stays silent and the restored chip
 * keeps its captured snapshot.
 */
export function matchesWebElementContextRevalidation(
  request: WebElementContextRevalidationRequest,
  tab: { workspaceKey: string; currentUrl: string },
): boolean {
  if (!tab.currentUrl) return false;
  try {
    if (getWebElementContextWorkspaceKey(request.workspacePath, request.workspaceIdentity) !== tab.workspaceKey) return false;
    const captured = new URL(request.pageUrl);
    const current = new URL(tab.currentUrl);
    if (captured.origin !== "null") return captured.origin === current.origin;
    if (captured.protocol !== "file:" || current.protocol !== "file:" || captured.host || current.host) return false;
    captured.hash = "";
    current.hash = "";
    return captured.href === current.href;
  } catch {
    return false;
  }
}

// A navigation can finish while the guest is resolving the selector.
export async function repickOnOwningPage<T extends { payload: { pageUrl: string }; isCurrent?: () => boolean }>(
  request: WebElementContextRevalidationRequest,
  tab: { workspaceKey: string; currentUrl: string },
  pick: () => Promise<T | null>,
): Promise<T | null> {
  if (!matchesWebElementContextRevalidation(request, tab)) return null;
  const result = await pick();
  if (!result || result.isCurrent?.() === false) return null;
  return matchesWebElementContextRevalidation(request, { ...tab, currentUrl: result.payload.pageUrl }) ? result : null;
}
