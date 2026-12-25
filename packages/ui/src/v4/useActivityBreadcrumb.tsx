// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  breadcrumbLabel,
  foldTargetForClick,
  resolveBreadcrumb,
  type ActivityFold,
  type Breadcrumb,
} from "@/v4/activityBreadcrumb.js";

export const TID_ACTIVITY_BREADCRUMB = "activity-breadcrumb";
const FOLD_ROOT = '[data-slot="collapsible"][data-state="open"]';
const FOLD_TRIGGER = '[data-slot="collapsible-trigger"]';

interface MeasuredFold extends ActivityFold {
  trigger: HTMLElement;
  root: HTMLElement;
}

function measureFolds(scroll: HTMLElement): MeasuredFold[] {
  const scrollTop = scroll.scrollTop;
  const scrollRect = scroll.getBoundingClientRect();
  const folds: MeasuredFold[] = [];
  scroll.querySelectorAll<HTMLElement>(FOLD_ROOT).forEach((root, index) => {
    const trigger = root.querySelector<HTMLElement>(FOLD_TRIGGER);
    const label = trigger?.textContent?.replace(/\s+/gu, " ").trim().slice(0, 60);
    if (!trigger || !label) return;
    const triggerRect = trigger.getBoundingClientRect();
    const rootRect = root.getBoundingClientRect();
    folds.push({
      id: `fold-${index}`,
      label,
      kind: "activity",
      expanded: true,
      // The fold's header counts as scrolled off once its bottom edge is above the viewport top.
      headerTop: triggerRect.bottom - scrollRect.top + scrollTop,
      bottom: rootRect.bottom - scrollRect.top + scrollTop,
      trigger,
      root,
    });
  });
  return folds;
}

/**
 * One-line sticky breadcrumb for the transcript (row 2085): while the top of the viewport is inside an expanded
 * activity, thinking or tool fold whose header has scrolled off, it names the path of folds; a click folds the
 * innermost one and brings its header back into view.
 */
export function useActivityBreadcrumb(scrollRef: RefObject<HTMLElement | null>) {
  const [breadcrumb, setBreadcrumb] = useState<Breadcrumb | null>(null);
  const foldsRef = useRef<MeasuredFold[]>([]);
  const frame = useRef<number | null>(null);

  const recompute = useCallback(() => {
    frame.current = null;
    const scroll = scrollRef.current;
    if (!scroll) return;
    foldsRef.current = measureFolds(scroll);
    const next = resolveBreadcrumb(foldsRef.current, scroll.scrollTop);
    setBreadcrumb((previous) =>
      previous && next && previous.foldIds.join() === next.foldIds.join() ? previous : next,
    );
  }, [scrollRef]);

  const schedule = useCallback(() => {
    if (frame.current === null) frame.current = requestAnimationFrame(recompute);
  }, [recompute]);

  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    scroll.addEventListener("scroll", schedule, { passive: true });
    const mutations =
      typeof MutationObserver === "undefined" ? null : new MutationObserver(schedule);
    mutations?.observe(scroll, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state"] });
    schedule();
    return () => {
      scroll.removeEventListener("scroll", schedule);
      mutations?.disconnect();
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    };
  }, [schedule, scrollRef]);

  const fold = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll || !breadcrumb) return;
    const target = foldsRef.current.find((candidate) => candidate.id === foldTargetForClick(breadcrumb));
    if (!target) return;
    const headerOffset = target.headerTop;
    target.trigger.click();
    // Fold, then bring the header back to the top of the transcript.
    requestAnimationFrame(() => {
      const triggerRect = target.trigger.getBoundingClientRect();
      const scrollRect = scroll.getBoundingClientRect();
      scroll.scrollTop = triggerRect.top - scrollRect.top + scroll.scrollTop - 8 || headerOffset;
    });
  }, [breadcrumb, scrollRef]);

  return { breadcrumb, fold };
}

export function ActivityBreadcrumbBar({
  breadcrumb,
  onFold,
}: {
  breadcrumb: Breadcrumb | null;
  onFold: () => void;
}) {
  if (!breadcrumb) return null;
  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex justify-center px-4">
      <button
        type="button"
        data-testid={TID_ACTIVITY_BREADCRUMB}
        onClick={onFold}
        title="Fold this section and jump to its header"
        className="pointer-events-auto max-w-full truncate rounded-b-lg border border-t-0 border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1 text-ui-sm text-foreground-subtle shadow-sm hover:bg-[var(--color-hover)]"
      >
        {breadcrumbLabel(breadcrumb)}
      </button>
    </div>
  );
}
