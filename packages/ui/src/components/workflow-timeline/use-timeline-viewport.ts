import { useEffect, useLayoutEffect, useState } from "react";

/**
 * Three scroll metrics ( scrollLeft / clientWidth / scrollWidth) with the "Scrolling" label.
 * Scroll events are coalesced; size changes go through ResizeObserver (the container and the content layer are observed, and the draft scan is rerun for every station discovery in the content).
 * jsdom reports a size of 0 (weight 0), so consumers do not fold anything — the static test result stays constant, pixel by pixel.
 *
 * using **the elements** rather than ref objects as dependencies: the draft may not exist at first, and the scrolling layer mounts later,
 * using ref objects as dependencies would make the effect meet null at first, return early and then never run again — the listener is never attached, and the view is left only when the width changes
 * at that time the old measurement, the latest station is permanently cut off to the right; the callback ref places it into a transition state: appearing on the line, leaving and unmounting.
 *
 * The numbers do not change and the object does not change ResizeObserver and
 * the scroll rebound with a new object each time would make the timeline re-render once; these excess updates during the empty rebound are batched together with React updates
 * counting the account.
 */
export interface TimelineViewport {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
  /** Recently 800ms It is rotated (the rotating line is shown here). */
  scrolling: boolean;
}

const SCROLLING_MS = 800;
const EMPTY: TimelineViewport = { clientWidth: 0, scrollLeft: 0, scrollWidth: 0, scrolling: false };

function measure(element: HTMLElement): Omit<TimelineViewport, "scrolling"> {
  return {
    clientWidth: element.clientWidth,
    scrollLeft: element.scrollLeft,
    scrollWidth: element.scrollWidth,
  };
}

/** put one measurement and enter a viewpoint; three numbers and scrolling Not changed and returned to the last React This is the way to jump this rendering. */
function merge(
  previous: TimelineViewport,
  measured: Omit<TimelineViewport, "scrolling">,
  scrolling = previous.scrolling,
): TimelineViewport {
  return previous.clientWidth === measured.clientWidth &&
    previous.scrollLeft === measured.scrollLeft &&
    previous.scrollWidth === measured.scrollWidth &&
    previous.scrolling === scrolling
    ? previous
    : { ...measured, scrolling };
}

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export function useTimelineViewport(
  /** rolled layer elements; not hanged (project first) or had been removed when null. */
  element: HTMLElement | null,
  /** Content changes (stations number, width): change and re-mates once. */
  contentKey: number,
): TimelineViewport {
  const [viewport, setViewport] = useState<TimelineViewport>(EMPTY);

  useIsomorphicLayoutEffect(() => {
    if (element === null) return;
    setViewport((previous) => merge(previous, measure(element)));
  }, [element, contentKey]);

  useEffect(() => {
    if (element === null) return;
    let frame: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onScroll = () => {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        setViewport((previous) => merge(previous, measure(element), true));
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = undefined;
          setViewport((previous) =>
            previous.scrolling ? { ...previous, scrolling: false } : previous,
          );
        }, SCROLLING_MS);
      });
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        setViewport((previous) => merge(previous, measure(element)));
      });
      observer.observe(element);
      const content = element.firstElementChild;
      if (content !== null) observer.observe(content);
    }
    return () => {
      element.removeEventListener("scroll", onScroll);
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (timer !== undefined) clearTimeout(timer);
      observer?.disconnect();
    };
  }, [element]);

  return viewport;
}
