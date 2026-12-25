// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// State of the Review pane guide rail (specs/review-and-diff.md, "Guide rail"): the model built from a
// finished review's reading order and the pane's scope, and the current step walked by Start, Next
// and Back. The step resets when the review or its reading order changes.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ChangeReviewEntry } from "@/lib/changeReviewStore.js";
import {
  buildGuideRailModel,
  nextGuideStep,
  previousGuideStep,
  type GuideRailModel,
  type GuideRailStep,
} from "@/lib/reviewGuideRail.js";

export interface ReviewGuideRailController {
  /** Null when no finished review gave a reading order. */
  model: GuideRailModel | null;
  entryKey: string | null;
  /** Index of the current step, or -1 before Start. */
  current: number;
  start(): void;
  next(): void;
  back(): void;
  canNext: boolean;
  canBack: boolean;
}

export function useReviewGuideRail(params: {
  entry: ChangeReviewEntry | null;
  scope: ReadonlyArray<{ changePath: string; path: string }>;
  onGoToStep: (step: GuideRailStep) => void;
}): ReviewGuideRailController {
  const { entry, scope, onGoToStep } = params;
  const readingOrder = entry?.status === "done" ? (entry.readingOrder ?? null) : null;
  const model = useMemo(() => {
    if (!entry || !readingOrder || readingOrder.length === 0) return null;
    const dismissed = new Set(entry.dismissedIds);
    const open = entry.findings.filter((finding) => !dismissed.has(finding.id));
    return buildGuideRailModel({ readingOrder, scope, openFindings: open });
  }, [entry, readingOrder, scope]);
  const [current, setCurrent] = useState(-1);
  const signature = entry ? `${entry.key}|${entry.operationId}|${entry.finishedAt ?? ""}` : "";
  useEffect(() => setCurrent(-1), [signature]);

  const goTo = useCallback(
    (index: number | null) => {
      if (index === null || !model) return;
      const step = model.steps[index];
      if (!step?.enabled) return;
      setCurrent(index);
      onGoToStep(step);
    },
    [model, onGoToStep],
  );
  const start = useCallback(() => goTo(model ? nextGuideStep(model.steps, -1) : null), [goTo, model]);
  const next = useCallback(() => {
    if (!model) return;
    goTo(current < 0 ? nextGuideStep(model.steps, -1) : nextGuideStep(model.steps, current));
  }, [current, goTo, model]);
  const back = useCallback(() => {
    if (!model || current < 0) return;
    goTo(previousGuideStep(model.steps, current));
  }, [current, goTo, model]);
  return {
    model,
    entryKey: entry?.key ?? null,
    current,
    start,
    next,
    back,
    canNext: model ? nextGuideStep(model.steps, current) !== null : false,
    canBack: model && current >= 0 ? previousGuideStep(model.steps, current) !== null : false,
  };
}
