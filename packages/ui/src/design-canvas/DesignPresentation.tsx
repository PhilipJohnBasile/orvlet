// Presenting a design canvas deck (specs/design-canvas.md): full screen inside the window, the slide
// as large as fits. A modal dialog that takes focus, handles its keys before the composer and the
// task view (so Escape that ends it never reaches the task view's Escape-to-stop) and returns focus
// on exit. It opens in the window that shows the canvas: a popped-out side pane's own window too.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeftIcon, ChevronRightIcon, XIcon } from "lucide-react";
import { DESIGN_SLIDE_SIZE } from "@orvlet/shared/design-canvas";
import { Button } from "@/components/ui/button.js";
import { presentationKeyForEvent, presentationSlideScale } from "./designCanvasModel.js";
import { DesignSlideSurface, ScaledDesignBox } from "./DesignSlideSurface.js";
import { slideAnnouncement, slideTitle } from "./designDeckModel.js";

const CONTROL_CLASS = "text-neutral-200 hover:bg-white/10 hover:text-white";
/** Clicks on these elements inside a slide do not advance it. */
const INTERACTIVE_SELECTOR = "a,button,input,select,textarea,summary,[role=button]";
/** Space presses these controls itself (its default action), so it does not change the slide. */
const SPACE_ACTIVATED_SELECTOR = "button,input,select,textarea,summary,[role=button]";

/** Whether Space belongs to a focused control of the presentation rather than to the slides. */
function isSpaceForFocusedControl(dialog: HTMLElement | null, event: KeyboardEvent): boolean {
  if (!dialog || event.key !== " " || event.metaKey || event.ctrlKey || event.altKey) return false;
  const active = dialog.ownerDocument.activeElement;
  return Boolean(
    active && active !== dialog && dialog.contains(active) && active.matches(SPACE_ACTIVATED_SELECTOR),
  );
}

/** Nothing has focus: the browser moved it to the body (for example from a removed element). */
function isNothingFocused(ownerDocument: Document): boolean {
  const active = ownerDocument.activeElement;
  return !active || active === ownerDocument.body || active === ownerDocument.documentElement;
}

/**
 * Tab and Shift+Tab move through the presentation's own controls while focus is inside it, and
 * bring focus back into it when nothing has focus, so they never reach the controls hidden behind
 * it. Focus in another element (another dialog opened above it) is left alone.
 */
function cycleFocus(dialog: HTMLElement | null, event: KeyboardEvent): void {
  if (!dialog || event.metaKey || event.ctrlKey || event.altKey) return;
  const ownerDocument = dialog.ownerDocument;
  const active = ownerDocument.activeElement as HTMLElement | null;
  const inside = Boolean(active && dialog.contains(active));
  if (!inside && !isNothingFocused(ownerDocument)) return;
  const focusable = [
    dialog,
    ...dialog.querySelectorAll<HTMLElement>("a[href], button:not([disabled])"),
  ];
  let next: number;
  if (inside) {
    const current = Math.max(0, focusable.indexOf(active!));
    next = (current + (event.shiftKey ? -1 : 1) + focusable.length) % focusable.length;
  } else {
    // From nothing focused: the first control, or the last one with Shift+Tab.
    next = event.shiftKey ? focusable.length - 1 : Math.min(1, focusable.length - 1);
  }
  event.preventDefault();
  event.stopPropagation();
  focusable[next]?.focus({ preventScroll: true });
}

function slideScaleOf(view: Window): number {
  return presentationSlideScale(view.innerWidth, view.innerHeight);
}

export function DesignPresentation(props: {
  slides: string[];
  title: string;
  path?: string;
  /** The slide shown first (0-based); the deck's thumbnail list starts a presentation at the chosen slide. */
  startIndex?: number;
  /**
   * The document that shows the canvas. A popped-out side pane moves the canvas into its own
   * window's document, and the presentation belongs to that window.
   */
  hostDocument?: Document;
  onExit: () => void;
}) {
  const count = Math.max(1, props.slides.length);
  const initialIndex = Math.min(count - 1, Math.max(0, Math.trunc(props.startIndex ?? 0)));
  const [index, setIndex] = useState(initialIndex);
  const indexRef = useRef(initialIndex);
  const onExitRef = useRef(props.onExit);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  // The window the user presents in: a popped-out pane's own window, else this one.
  const ownerDocument = props.hostDocument ?? document;
  const host = ownerDocument.body;
  const view = ownerDocument.defaultView ?? window;
  const [scale, setScale] = useState(() => slideScaleOf(view));

  useLayoutEffect(() => {
    onExitRef.current = props.onExit;
  }, [props.onExit]);

  const go = useCallback(
    (next: number) => {
      const clamped = Math.min(count - 1, Math.max(0, next));
      indexRef.current = clamped;
      setIndex(clamped);
    },
    [count],
  );

  useEffect(() => {
    const onResize = () => setScale(slideScaleOf(view));
    onResize();
    view.addEventListener("resize", onResize);
    return () => view.removeEventListener("resize", onResize);
  }, [view]);

  // Closing the window it is presented in (a popped-out pane's) ends the presentation; the canvas
  // itself goes back to the side pane.
  useEffect(() => {
    const onPageHide = () => onExitRef.current();
    view.addEventListener("pagehide", onPageHide);
    return () => view.removeEventListener("pagehide", onPageHide);
  }, [view]);

  // Previous is disabled on the first slide and Next on the last. When the focused one becomes
  // disabled, focus moves to the presentation itself. Chromium may already have dropped focus to the
  // body by the time this runs (the built app does), so a control of the presentation that lost
  // focus to nothing and is now disabled counts as well (`droppedControlRef`, set on blur).
  const droppedControlRef = useRef<Element | null>(null);
  const refocusAfterDisabledControl = useCallback(() => {
    const dialog = dialogRef.current;
    if (!dialog?.isConnected) return;
    const active = ownerDocument.activeElement;
    const focusedDisabled = Boolean(
      active && active !== dialog && dialog.contains(active) && active.matches(":disabled"),
    );
    const dropped = droppedControlRef.current;
    const droppedDisabled = Boolean(
      dropped && dialog.contains(dropped) && dropped.matches(":disabled") && isNothingFocused(ownerDocument),
    );
    if (focusedDisabled || droppedDisabled) {
      droppedControlRef.current = null;
      dialog.focus({ preventScroll: true });
    }
  }, [ownerDocument]);
  useLayoutEffect(() => {
    refocusAfterDisabledControl();
  }, [index, refocusAfterDisabledControl]);
  // A native listener: React ignores events dispatched while it commits, and the browser can blur
  // the control during the very commit that disables it.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const onFocusOut = (event: FocusEvent) => {
      // Focus moving to another element (inside or outside) is left alone; only focus lost to
      // nothing from one of the presentation's own controls is tracked.
      // (No `instanceof`: a popped-out pane's document has its own Element.)
      const target = event.target as Element | null;
      if (event.relatedTarget || !target || target === dialog || typeof target.matches !== "function") return;
      droppedControlRef.current = target;
      // The browser can drop focus from a just-disabled control after this render's layout effect
      // (its focus fix-up runs later), so check again once the current task is done.
      view.setTimeout(refocusAfterDisabledControl, 0);
    };
    dialog.addEventListener("focusout", onFocusOut);
    return () => dialog.removeEventListener("focusout", onFocusOut);
  }, [refocusAfterDisabledControl, view]);

  // Take focus while presenting and give it back to whatever had it (the Present button). Focus is
  // not forced back on `focusin`: that would fight another dialog's focus trap.
  useEffect(() => {
    const previous = ownerDocument.activeElement as HTMLElement | null;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      if (previous?.isConnected && typeof previous.focus === "function") {
        previous.focus({ preventScroll: true });
      }
    };
  }, [ownerDocument]);

  // Capture phase on the window: the presentation's keys stop here, before the composer, the task
  // view's Escape-to-stop or any other bubbling handler sees them. Window shortcuts registered at
  // startup (useAppKeyboard) run before this listener; a key one of them handled is left to it.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // A window shortcut that ran first already did something with this press.
      if (event.defaultPrevented) return;
      if (event.key === "Tab") {
        cycleFocus(dialogRef.current, event);
        return;
      }
      if (isSpaceForFocusedControl(dialogRef.current, event)) {
        // Not canceled: the focused button's own Space activation presses it, like Enter.
        event.stopPropagation();
        return;
      }
      const next = presentationKeyForEvent(event, indexRef.current, count);
      if (next === null) return;
      event.preventDefault();
      event.stopPropagation();
      if (next === "exit") onExitRef.current();
      else go(next);
    };
    view.addEventListener("keydown", onKey, true);
    return () => view.removeEventListener("keydown", onKey, true);
  }, [count, go, view]);

  return createPortal(
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-[1000] flex flex-col items-center justify-center bg-black outline-none"
      role="dialog"
      aria-modal="true"
      aria-label={`Presenting ${props.title}`}
      data-testid="design-presentation"
      onClick={(event) => {
        const target = event.target as Element | null;
        if (target?.closest?.(INTERACTIVE_SELECTOR)) return;
        go(indexRef.current + 1);
      }}
    >
      <ScaledDesignBox
        width={DESIGN_SLIDE_SIZE.width}
        height={DESIGN_SLIDE_SIZE.height}
        zoom={scale}
        className="shadow-lg"
        testId="design-presentation-slide"
      >
        <DesignSlideSurface
          content={props.slides[index] ?? ""}
          title={`${props.title} ${index + 1}`}
          {...(props.path ? { path: props.path } : {})}
        />
      </ScaledDesignBox>
      {/* Announced to screen readers on every slide change: "Slide 3 of 8: Costs". */}
      <p className="sr-only" role="status" aria-live="polite" data-testid="design-presentation-announcement">
        {slideAnnouncement(index, count, props.slides[index] ?? "")}
      </p>
      <div className="mt-3 flex items-center gap-2 text-ui-sm text-neutral-400">
        <Button
          size="xs"
          variant="ghost"
          className={CONTROL_CLASS}
          disabled={index === 0}
          onClick={() => go(indexRef.current - 1)}
          data-testid="design-presentation-previous"
        >
          <ChevronLeftIcon className="size-3.5" /> Previous
        </Button>
        <span data-testid="design-presentation-counter">
          {index + 1} / {count}
        </span>
        <span className="max-w-[40ch] truncate text-neutral-300" data-testid="design-presentation-title">
          {slideTitle(props.slides[index] ?? "", index)}
        </span>
        <Button
          size="xs"
          variant="ghost"
          className={CONTROL_CLASS}
          disabled={index >= count - 1}
          onClick={() => go(indexRef.current + 1)}
          data-testid="design-presentation-next"
        >
          Next <ChevronRightIcon className="size-3.5" />
        </Button>
        <Button
          size="xs"
          variant="ghost"
          className={CONTROL_CLASS}
          onClick={() => onExitRef.current()}
          data-testid="design-presentation-end"
        >
          <XIcon className="size-3.5" /> End
        </Button>
        <span className="text-neutral-500">Esc to end</span>
      </div>
    </div>,
    host,
  );
}
