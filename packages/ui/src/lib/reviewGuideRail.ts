// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Review guide rail (specs/review-and-diff.md, "Guide rail"): turns the reviewer's reading order, the
// files in the pane's scope and the open findings into numbered steps, and walks them with Start,
// Next and Back. A step whose file is outside the scope is disabled and skipped. Pure.
import {
  computeChangeReviewVerdict,
  formatChangeReviewVerdict,
  type ChangeReviewVerdictSummary,
} from "@orvlet/shared/change-review";

export interface GuideRailReadingStep {
  path: string;
  why: string;
}

export interface GuideRailFinding {
  id: string;
  path: string;
  changePath: string;
  severity: "high" | "medium" | "low";
  priority?: "P0" | "P1" | "P2" | "P3";
}

export interface GuideRailStep {
  /** 0-based position in the reading order. */
  index: number;
  path: string;
  why: string;
  /** The pane's change path when the file is in scope, else null (the step is disabled). */
  changePath: string | null;
  enabled: boolean;
  findings: GuideRailFinding[];
}

export interface GuideRailModel {
  steps: GuideRailStep[];
  verdict: ChangeReviewVerdictSummary;
  verdictText: string;
  openFindingCount: number;
  enabledCount: number;
}

/** "./src/a.ts" and "/src/a.ts" match "src/a.ts"; backslashes are slashes. */
export function normalizeGuidePath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

export function buildGuideRailModel(input: {
  readingOrder: readonly GuideRailReadingStep[];
  /** Files of the pane's current scope: the pane's change path and the workspace-relative path. */
  scope: ReadonlyArray<{ changePath: string; path: string }>;
  openFindings: readonly GuideRailFinding[];
}): GuideRailModel {
  const byPath = new Map<string, string>();
  for (const file of input.scope) {
    byPath.set(normalizeGuidePath(file.path), file.changePath);
    byPath.set(normalizeGuidePath(file.changePath), file.changePath);
  }
  const seen = new Set<string>();
  const steps: GuideRailStep[] = [];
  for (const item of input.readingOrder) {
    const key = normalizeGuidePath(item.path);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const changePath = byPath.get(key) ?? null;
    steps.push({
      index: steps.length,
      path: item.path,
      why: item.why,
      changePath,
      enabled: changePath !== null,
      findings: changePath === null ? [] : input.openFindings.filter((finding) => normalizeGuidePath(finding.path) === key || finding.changePath === changePath),
    });
  }
  const verdict = computeChangeReviewVerdict(input.openFindings);
  return {
    steps,
    verdict,
    verdictText: formatChangeReviewVerdict(verdict),
    openFindingCount: input.openFindings.length,
    enabledCount: steps.filter((step) => step.enabled).length,
  };
}

/** First enabled step strictly after `from` (-1 starts at the top); null when there is none. */
export function nextGuideStep(steps: readonly GuideRailStep[], from: number): number | null {
  for (let index = from + 1; index < steps.length; index += 1) if (steps[index]!.enabled) return index;
  return null;
}

/** Last enabled step strictly before `from`; null when there is none. */
export function previousGuideStep(steps: readonly GuideRailStep[], from: number): number | null {
  for (let index = Math.min(from, steps.length) - 1; index >= 0; index -= 1) if (steps[index]!.enabled) return index;
  return null;
}

export type GuideRailKey = "next" | "back";

export interface GuideRailKeyEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented?: boolean;
  target: unknown;
}

function isTypingTarget(target: unknown): boolean {
  const element = target as { tagName?: unknown; isContentEditable?: unknown; closest?: unknown } | null;
  if (!element || typeof element.tagName !== "string") return false;
  const tag = element.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  if (element.isContentEditable === true) return true;
  if (typeof element.closest === "function") {
    return Boolean((element as unknown as Element).closest('[contenteditable=""],[contenteditable="true"],[role="textbox"]'));
  }
  return false;
}

/** N and P inside the Review pane; ignored with modifiers or while typing. */
export function getGuideRailKey(event: GuideRailKeyEvent): GuideRailKey | null {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null;
  if (isTypingTarget(event.target)) return null;
  const key = event.key.toLowerCase();
  return key === "n" ? "next" : key === "p" ? "back" : null;
}
