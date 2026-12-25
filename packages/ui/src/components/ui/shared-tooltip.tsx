// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Delegated single-popup tooltip provider for long conversation and file surfaces
// (specs/file-preview.md, row 3299). Mounts one shared popup instead of a Radix Tooltip root
// per message action button or chip.
"use client";

import {
  cloneElement,
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "../lib/utils.js";
import { useOverlayPortalContainer } from "./overlay-portal-container.js";

const OPEN_DELAY_MS = 450;
const REOPEN_WINDOW_MS = 400;
const CLOSE_GRACE_MS = 100;

export interface SharedTooltipContent {
  readonly render: () => ReactNode;
  readonly contentKey?: unknown;
  readonly side?: "top" | "bottom" | "left" | "right";
  readonly sideOffset?: number;
  readonly className?: string;
}

interface SharedTooltipState extends SharedTooltipContent {
  readonly anchor: HTMLElement;
  readonly open: boolean;
}

interface SharedTooltipApi {
  show(anchor: HTMLElement, content: SharedTooltipContent, immediate: boolean): void;
  refresh(anchor: HTMLElement, content: SharedTooltipContent): void;
  hide(anchor: HTMLElement): void;
  dismiss(anchor: HTMLElement): void;
  holdOpen(): void;
}

function setAriaDescribedBy(element: HTMLElement, id: string, present: boolean) {
  const tokens = (element.getAttribute("aria-describedby") ?? "").split(/\s+/u).filter(Boolean);
  const next = present
    ? tokens.includes(id)
      ? tokens
      : [...tokens, id]
    : tokens.filter((token) => token !== id);
  if (next.length > 0) element.setAttribute("aria-describedby", next.join(" "));
  else element.removeAttribute("aria-describedby");
}

const SharedTooltipContext = createContext<SharedTooltipApi | null>(null);

function computeTooltipPosition(
  anchor: HTMLElement,
  side: "top" | "bottom" | "left" | "right",
  sideOffset: number,
): { top: number; left: number; transform: string } {
  const rect = anchor.getBoundingClientRect();
  if (side === "bottom") {
    return { top: rect.bottom + sideOffset, left: rect.left + rect.width / 2, transform: "translate(-50%, 0)" };
  }
  if (side === "left") {
    return { top: rect.top + rect.height / 2, left: rect.left - sideOffset, transform: "translate(-100%, -50%)" };
  }
  if (side === "right") {
    return { top: rect.top + rect.height / 2, left: rect.right + sideOffset, transform: "translate(0, -50%)" };
  }
  return { top: rect.top - sideOffset, left: rect.left + rect.width / 2, transform: "translate(-50%, -100%)" };
}

/**
 * Mounts one delegated tooltip popup shared by all `ControlHintTooltip` / `useSharedTooltip`
 * triggers below it, avoiding per-item Radix Tooltip mounts on long transcripts.
 */
export function SharedTooltipProvider({ children }: { children: ReactNode }) {
  const popupId = useId();
  const overlayContainer = useOverlayPortalContainer();
  const [state, setState] = useState<SharedTooltipState | null>(null);
  const [position, setPosition] = useState<{ top: number; left: number; transform: string } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<SharedTooltipState | null>(null);
  const lastClosedAt = useRef(0);
  const current = useRef<SharedTooltipState | null>(null);

  const commit = (next: SharedTooltipState | null) => {
    current.current = next;
    setState(next);
  };
  const clearTimer = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    pending.current = null;
  };

  const [api] = useState<SharedTooltipApi>(() => ({
    show(anchor, content, immediate) {
      clearTimer();
      const alreadyOpen = current.current?.open === true;
      const withinReopen = typeof performance !== "undefined" && performance.now() - lastClosedAt.current < REOPEN_WINDOW_MS;
      if (immediate || alreadyOpen || withinReopen) {
        commit({ ...content, anchor, open: true });
        return;
      }
      pending.current = { ...content, anchor, open: true };
      timer.current = setTimeout(() => {
        const next = pending.current;
        pending.current = null;
        if (next) commit(next);
      }, OPEN_DELAY_MS);
    },
    refresh(anchor, content) {
      if (pending.current?.anchor === anchor) pending.current = { ...pending.current, ...content };
      const active = current.current;
      if (!active || active.anchor !== anchor) return;
      if (active.contentKey === content.contentKey && active.side === content.side && active.className === content.className) {
        return;
      }
      commit({ ...active, ...content });
    },
    hide(anchor) {
      if (current.current && current.current.anchor !== anchor) {
        clearTimer();
        return;
      }
      clearTimer();
      timer.current = setTimeout(() => {
        if (current.current?.open && typeof performance !== "undefined") {
          lastClosedAt.current = performance.now();
        }
        if (current.current) commit({ ...current.current, open: false });
      }, CLOSE_GRACE_MS);
    },
    dismiss(anchor) {
      clearTimer();
      if (current.current?.anchor !== anchor) return;
      if (current.current.open) lastClosedAt.current = 0;
      commit({ ...current.current, open: false });
    },
    holdOpen() {
      clearTimer();
    },
  }));

  useEffect(() => () => clearTimer(), []);

  const activeAnchor = state?.open ? state.anchor : null;
  useEffect(() => {
    if (!activeAnchor) return;
    setAriaDescribedBy(activeAnchor, popupId, true);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") api.dismiss(activeAnchor);
    };
    const onScroll = () => api.dismiss(activeAnchor);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      setAriaDescribedBy(activeAnchor, popupId, false);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [activeAnchor, api, popupId]);

  useLayoutEffect(() => {
    if (!state?.open) {
      setPosition(null);
      return;
    }
    setPosition(computeTooltipPosition(state.anchor, state.side ?? "top", state.sideOffset ?? 6));
  }, [state]);

  const portalTarget = overlayContainer ?? (typeof document !== "undefined" ? document.body : null);
  const popup =
    state?.open && position && portalTarget
      ? createPortal(
          <div
            id={popupId}
            role="tooltip"
            data-slot="shared-tooltip-content"
            data-side={state.side ?? "top"}
            style={{ position: "fixed", top: position.top, left: position.left, transform: position.transform }}
            className={cn(
              "z-50 inline-flex w-fit max-w-xs items-center gap-1.5 rounded-lg border border-popover-border bg-tooltip px-3 py-1.5 text-ui-sm text-tooltip-foreground shadow-lg pointer-events-auto",
              state.className,
            )}
            onMouseEnter={() => api.holdOpen()}
            onMouseLeave={() => api.hide(state.anchor)}
          >
            {state.render()}
          </div>,
          portalTarget,
        )
      : null;

  return (
    <SharedTooltipContext.Provider value={api}>
      {children}
      {popup}
    </SharedTooltipContext.Provider>
  );
}

export interface SharedTooltipTriggerProps {
  onPointerEnter: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave: (event: PointerEvent<HTMLElement>) => void;
  onFocus: (event: FocusEvent<HTMLElement>) => void;
  onBlur: (event: FocusEvent<HTMLElement>) => void;
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
}

/** Returns delegated tooltip event props inside a SharedTooltipProvider, or null outside one. */
export function useSharedTooltip(content: SharedTooltipContent): SharedTooltipTriggerProps | null {
  const api = useContext(SharedTooltipContext);
  const anchorRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (api && anchorRef.current) api.refresh(anchorRef.current, content);
  }, [api, content]);
  if (!api) return null;
  return {
    onPointerEnter: (event) => {
      if (event.pointerType === "touch") return;
      anchorRef.current = event.currentTarget;
      api.show(event.currentTarget, content, false);
    },
    onPointerLeave: (event) => api.hide(event.currentTarget),
    onFocus: (event) => {
      anchorRef.current = event.currentTarget;
      api.show(event.currentTarget, content, true);
    },
    onBlur: (event) => api.hide(event.currentTarget),
    onPointerDown: (event) => api.dismiss(event.currentTarget),
  };
}

type TriggerHandlers = Partial<Record<keyof SharedTooltipTriggerProps, (event: never) => void>>;

export function withSharedTooltip<Props>(
  element: ReactElement<Props>,
  tooltip: SharedTooltipTriggerProps,
): ReactElement {
  const own = element.props as TriggerHandlers;
  const merged: Record<string, (event: never) => void> = {};
  for (const key of Object.keys(tooltip) as Array<keyof SharedTooltipTriggerProps>) {
    const shared = tooltip[key] as (event: never) => void;
    const mine = own[key];
    merged[key] = mine
      ? (event) => {
          mine(event);
          shared(event);
        }
      : shared;
  }
  return cloneElement(element, merged as Partial<Props>);
}
