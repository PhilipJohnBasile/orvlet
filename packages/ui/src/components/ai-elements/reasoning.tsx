/*
 * Derived from vercel/ai-elements (packages/elements/src/reasoning.tsx).
 * Copyright 2023 Vercel, Inc. Licensed under Apache-2.0.
 * Modified by Orvlet: local integration, formatting and adaptations.
 * See THIRD-PARTY-NOTICES.md in the repository root for license and provenance.
 */
"use client";

import { useControllableState } from "@radix-ui/react-use-controllable-state";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible.js";
import { cn } from "../lib/utils.js";
import { TID_CHAT_REASONING_CONTENT, TID_CHAT_REASONING_TRIGGER } from "@orvlet/shared";
import { BrainIcon, ChevronRightIcon } from "lucide-react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { QueuedSummaryContent } from "@/ToolCallBlocks/QueuedSummaryContent.js";
import { SummaryPreviewContext } from "@/ToolCallBlocks/summaryGroupContext.js";
import type { ComponentProps, CSSProperties, ReactNode } from "react";

export { SummaryPreviewContext } from "@/ToolCallBlocks/summaryGroupContext.js";
import {
  useBottomFollowingScroll,
  type ScrollMetrics,
} from "@/mentions/components/scrollMask.js";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { pluralMessageId } from "@/lib/pluralMessageId.js";

interface ReasoningContextValue {
  isStreaming: boolean;
  isOpen: boolean;
  shouldRenderContent: boolean;
  setIsOpen: (open: boolean) => void;
  duration: number | undefined;
}

const ReasoningContext = createContext<ReasoningContextValue | null>(null);

export const useReasoning = () => {
  const context = useContext(ReasoningContext);
  if (!context) {
    throw new Error("Reasoning components must be used within Reasoning");
  }
  return context;
};

export type ReasoningProps = ComponentProps<typeof Collapsible> & {
  isStreaming?: boolean;
  autoCollapseKey?: string | number | null;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  duration?: number;
};

const MS_IN_S = 1000;
const REASONING_CONTENT_COLLAPSE_UNMOUNT_DELAY_MS = 300;
const REASONING_BOTTOM_LOCK_DISTANCE_PX = 2;

export function shouldAutoCollapseReasoning({
  autoCollapseKey,
  previousAutoCollapseKey,
  userInteracted,
}: {
  autoCollapseKey: string | number | null | undefined;
  previousAutoCollapseKey: string | number | null | undefined;
  userInteracted: boolean;
}) {
  return autoCollapseKey != null && autoCollapseKey !== previousAutoCollapseKey && !userInteracted;
}

export function getReasoningBottomDistance({
  clientHeight,
  scrollHeight,
  scrollTop,
}: ScrollMetrics) {
  return Math.max(0, scrollHeight - clientHeight - scrollTop);
}

export function isReasoningScrollAtBottom(metrics: ScrollMetrics) {
  return getReasoningBottomDistance(metrics) <= REASONING_BOTTOM_LOCK_DISTANCE_PX;
}

export const Reasoning = memo(
  ({
    className,
    isStreaming = false,
    autoCollapseKey = null,
    open,
    defaultOpen = false,
    onOpenChange,
    duration: durationProp,
    children,
    ...props
  }: ReasoningProps) => {
    const preview = useContext(SummaryPreviewContext);
    const isOpenControlled = preview || open !== undefined;
    const [isOpen, setIsOpen] = useControllableState<boolean>({
      defaultProp: defaultOpen,
      onChange: onOpenChange,
      prop: preview ? false : open,
    });
    const [duration, setDuration] = useControllableState<number | undefined>({
      defaultProp: undefined,
      prop: durationProp,
    });

    const startTimeRef = useRef<number | null>(null);
    const contentUnmountDelayRef = useRef<number | null>(null);
    const userInteractedRef = useRef(false);
    const previousAutoCollapseKeyRef = useRef<string | number | null>(null);
    const [shouldRenderContent, setShouldRenderContent] = useState(() => isOpen);
    const handleOpenChange = useCallback(
      (nextOpen: boolean) => {
        userInteractedRef.current = true;
        if (nextOpen) {
          setShouldRenderContent(true);
        }
        setIsOpen(nextOpen);
      },
      [setIsOpen],
    );

    useEffect(() => {
      if (!isStreaming) {
        if (startTimeRef.current !== null) {
          setDuration(Math.ceil((Date.now() - startTimeRef.current) / MS_IN_S));
        }
        startTimeRef.current = null;
        return;
      }

      if (startTimeRef.current === null) {
        startTimeRef.current = Date.now();
      }

      // Collection mode shows the streaming summary; there is no need to trigger the whole component every second for the time it takes to hide the reasoning reward;
      // Subscriptions are submitted with the same start time and continuous update time.
      if (!isOpen) {
        return;
      }

      const updateDuration = () => {
        if (startTimeRef.current === null) {
          return;
        }
        setDuration(Math.max(1, Math.ceil((Date.now() - startTimeRef.current) / MS_IN_S)));
      };

      updateDuration();
      const durationTimer = window.setInterval(updateDuration, MS_IN_S);
      return () => window.clearInterval(durationTimer);
    }, [isOpen, isStreaming, setDuration]);

    useEffect(() => {
      const previousAutoCollapseKey = previousAutoCollapseKeyRef.current;
      previousAutoCollapseKeyRef.current = autoCollapseKey;

      if (isOpenControlled) {
        return;
      }

      // The output boundary is the end of the collected extra signal; after the user operates manually, the automatic rule cannot override the option.
      if (
        shouldAutoCollapseReasoning({
          autoCollapseKey,
          previousAutoCollapseKey,
          userInteracted: userInteractedRef.current,
        })
      ) {
        setIsOpen(false);
      }
    }, [autoCollapseKey, isOpenControlled, setIsOpen]);

    useEffect(() => {
      if (isOpen) {
        if (contentUnmountDelayRef.current !== null) {
          window.clearTimeout(contentUnmountDelayRef.current);
          contentUnmountDelayRef.current = null;
        }
        setShouldRenderContent(true);
        return;
      }

      if (!shouldRenderContent) {
        return;
      }

      // Thinking content cannot be removed immediately from children. Radix has high animation requirements.
      // The closed stage can still read the real content; wait 300ms, then remove the animation and remove the heavy DOM.
      contentUnmountDelayRef.current = window.setTimeout(() => {
        setShouldRenderContent(false);
        contentUnmountDelayRef.current = null;
      }, REASONING_CONTENT_COLLAPSE_UNMOUNT_DELAY_MS);

      return () => {
        if (contentUnmountDelayRef.current !== null) {
          window.clearTimeout(contentUnmountDelayRef.current);
          contentUnmountDelayRef.current = null;
        }
      };
    }, [isOpen, shouldRenderContent]);

    useEffect(() => {
      return () => {
        if (contentUnmountDelayRef.current !== null) {
          window.clearTimeout(contentUnmountDelayRef.current);
        }
      };
    }, []);

    const contextValue = useMemo(
      () => ({ duration, isOpen, isStreaming, setIsOpen, shouldRenderContent }),
      [duration, isOpen, isStreaming, setIsOpen, shouldRenderContent],
    );

    return (
      <ReasoningContext.Provider value={contextValue}>
        <Collapsible
          // Summary preview embeds Reasoning inside a flex row; min-w-0 prevents default
          // min-width:auto from expanding past the viewport and breaking overflow measurement.
          className={cn("not-prose min-w-0 flex flex-col", className)}
          onOpenChange={handleOpenChange}
          open={isOpen}
          {...props}
        >
          {children}
        </Collapsible>
      </ReasoningContext.Provider>
    );
  },
);

export type ReasoningTriggerProps = ComponentProps<typeof CollapsibleTrigger> & {
  getThinkingMessage?: (isStreaming: boolean, duration?: number) => ReactNode;
  streamingText?: string;
};

export function scrollReasoningSummaryToEnd(
  viewport: Pick<HTMLElement, "scrollLeft" | "scrollWidth">,
) {
  viewport.scrollLeft = viewport.scrollWidth;
}

export function isReasoningSummaryOverflowing({
  clientWidth,
  scrollWidth,
}: Pick<HTMLElement, "clientWidth" | "scrollWidth">) {
  return scrollWidth > clientWidth + 1;
}

export function resolveReasoningStreamingSummary(
  streamingText: string,
): { key: string; text: string } | null {
  const lines = streamingText.replace(/\r\n?/gu, "\n").split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const text = lines[index]?.trim() ?? "";
    if (text.length > 0) {
      return { key: String(index), text };
    }
  }
  return null;
}

/**
 * The bold phrase a reasoning block opens with (`**Planning the change**` on its first line), shown in the
 * collapsed header instead of the generic label. Null when the first non-empty line is not led by bold text.
 */
export function resolveReasoningBoldLead(text: string): string | null {
  const firstLine = text.replace(/\r\n?/gu, "\n").split("\n").find((line) => line.trim().length > 0);
  const match = /^\s*(?:\*\*|__)(.+?)(?:\*\*|__)/u.exec(firstLine ?? "");
  const phrase = match?.[1]?.trim();
  return phrase ? phrase : null;
}

const REASONING_SUMMARY_MASK =
  "linear-gradient(to right, transparent 0, black 16px, black calc(100% - 16px), transparent 100%)";

export function getReasoningSummaryMaskStyle(isOverflowing: boolean): CSSProperties | undefined {
  if (!isOverflowing) {
    return undefined;
  }
  return {
    WebkitMaskImage: REASONING_SUMMARY_MASK,
    maskImage: REASONING_SUMMARY_MASK,
    WebkitMaskRepeat: "no-repeat",
    maskRepeat: "no-repeat",
    WebkitMaskSize: "100% 100%",
    maskSize: "100% 100%",
  };
}

export const ReasoningTrigger = memo(
  ({
    className,
    children,
    getThinkingMessage,
    streamingText = "",
    ...props
  }: ReasoningTriggerProps) => {
    const preview = useContext(SummaryPreviewContext);
    const { isStreaming, isOpen, duration } = useReasoning();
    const { intl } = useOrvletIntl();
    const streamingSummary =
      isStreaming && !isOpen ? resolveReasoningStreamingSummary(streamingText) : null;
    const streamingSummaryRef = useRef<HTMLSpanElement | null>(null);
    const streamingSummaryTextRef = useRef<HTMLSpanElement | null>(null);
    const [isStreamingSummaryOverflowing, setIsStreamingSummaryOverflowing] = useState(false);
    const isStreamingSummaryOverflowingRef = useRef(isStreamingSummaryOverflowing);
    const streamingSummaryText = streamingSummary?.text;

    useEffect(() => {
      const viewport = streamingSummaryRef.current;
      if (!viewport || !streamingSummaryText) {
        return;
      }

      const syncSummaryViewport = () => {
        const next = isReasoningSummaryOverflowing(viewport);
        // React #185 guard: even a functional updater returning the previous value can leave a
        // pending update under rapid synchronous ResizeObserver bursts; skip dispatch unless changed.
        if (next !== isStreamingSummaryOverflowingRef.current) {
          isStreamingSummaryOverflowingRef.current = next;
          setIsStreamingSummaryOverflowing(next);
        }
        // When the streaming summary exceeds the available width, normal overflow-hidden sticks to the
        // old prefix; push the single-line view to the end so new tokens stay visible.
        scrollReasoningSummaryToEnd(viewport);
      };

      syncSummaryViewport();
      if (typeof ResizeObserver === "undefined") {
        return;
      }
      const resizeObserver = new ResizeObserver(syncSummaryViewport);
      resizeObserver.observe(viewport);
      if (streamingSummaryTextRef.current) {
        resizeObserver.observe(streamingSummaryTextRef.current);
      }
      return () => resizeObserver.disconnect();
    }, [streamingSummaryText]);

    const boldLead = !isStreaming && !isOpen ? resolveReasoningBoldLead(streamingText) : null;
    const thoughtLabel = boldLead ? (
      <span className="min-w-0 max-w-[24ch] truncate" data-reasoning-bold-lead="true">
        {boldLead}
      </span>
    ) : (
      intl.formatMessage({ id: "chat.reasoning.thought" })
    );
    // In SummaryPreviewContext, a settled reasoning block shown in an open-ended summary group
    // header uses static shimmer text to signal the enclosing group is still running.
    const thoughtLabelClassName = cn(
      "font-medium text-foreground-subtlest",
      preview && "animated-gradient-text animated-gradient-text-subtle",
    );
    const thinkingMessage =
      getThinkingMessage?.(isStreaming, duration) ??
      (isStreaming && !isOpen ? (
        <span className="animated-gradient-text font-medium">
          {intl.formatMessage({ id: "chat.reasoning.thinking" })}
        </span>
      ) : duration === undefined ? (
        <span className="inline-flex items-center gap-2">
          {/* Use medium weight so the thought label matches tool summary labels in the timeline. */}
          <span className={thoughtLabelClassName}>{thoughtLabel}</span>
          <span className="font-normal text-foreground-subtlest">·</span>
          <span className="font-normal text-foreground-subtlest">
            {intl.formatMessage({ id: "chat.reasoning.durationFewSeconds" })}
          </span>
        </span>
      ) : (
        <span className="inline-flex items-center gap-2">
          <span className={thoughtLabelClassName}>{thoughtLabel}</span>
          <span className="font-normal text-foreground-subtlest">·</span>
          <span className="font-normal text-foreground-subtlest">
            {intl.formatMessage(
              { id: pluralMessageId("chat.reasoning.durationSeconds", duration) },
              { seconds: String(duration) },
            )}
          </span>
        </span>
      ));

    const summaryClassName = cn(
      "group/reasoning inline-flex max-w-full min-w-0 items-center gap-2 self-start text-ui-base transition-colors",
      className,
    );
    const summaryContent = (
      <>
        {children ?? (
          <>
            {/* thinking persists throughout a long streaming response, and a spinning loader would occupy rendering resources long-term;
            running mode keeps the document from flickering, and the icon is fixed as the static thinking icon. */}
            <BrainIcon
              data-summary-leading-icon
              className="size-4 shrink-0 text-foreground-subtlest"
            />
            {/* The right-side streaming summary is extended content; if the left-side label is also allowed to flex-shrink,
                a long summary will wrap the thinking state labels onto several lines. Fix the literal label width and let only the summary occupy the remaining space. */}
            <span className="shrink-0 whitespace-nowrap" data-reasoning-label="true">
              {thinkingMessage}
            </span>
            {streamingSummary ? <span className="shrink-0 text-foreground-subtlest">·</span> : null}
            {streamingSummary ? (
              <span
                ref={streamingSummaryRef}
                className="min-w-0 flex-1 overflow-hidden whitespace-nowrap text-foreground-subtle"
                data-reasoning-streaming-mask={isStreamingSummaryOverflowing ? "both" : "none"}
                data-reasoning-streaming-line="true"
                data-reasoning-streaming-roll="true"
                style={getReasoningSummaryMaskStyle(isStreamingSummaryOverflowing)}
              >
                <QueuedSummaryContent
                  contentKey={`reasoning-line:${streamingSummary.key}`}
                  contentRefreshVersion={streamingSummary.text}
                  primaryText={
                    <span
                      ref={streamingSummaryTextRef}
                      className="inline-block min-w-max"
                      data-reasoning-streaming-text="true"
                    >
                      {streamingSummary.text}
                    </span>
                  }
                  enabled={!preview}
                />
              </span>
            ) : null}
            {!preview ? (
              <ChevronRightIcon
                data-summary-chevron
                aria-hidden
                className={cn(
                  "size-4 shrink-0 text-foreground-subtlest transition-opacity transition-transform",
                  isOpen
                    ? "rotate-90 opacity-100"
                    : "rotate-0 opacity-0 group-hover/reasoning:opacity-100",
                )}
              />
            ) : null}
          </>
        )}
      </>
    );

    if (preview) {
      return (
        <div data-reasoning-preview="true" className={summaryClassName}>
          {summaryContent}
        </div>
      );
    }

    return (
      <CollapsibleTrigger
        data-testid={TID_CHAT_REASONING_TRIGGER}
        className={summaryClassName}
        {...props}
      >
        {summaryContent}
      </CollapsibleTrigger>
    );
  },
);

export type ReasoningContentProps = ComponentProps<typeof CollapsibleContent> & {
  children: string;
  variant?: "default" | "nested";
};

export const ReasoningContent = memo(
  ({ className, children, forceMount, variant = "default", ...props }: ReasoningContentProps) => {
    const preview = useContext(SummaryPreviewContext);
    const { isOpen, shouldRenderContent } = useReasoning();
    const shouldRenderChildren = !preview && (isOpen || shouldRenderContent || Boolean(forceMount));
    const {
      scrollRef,
      contentRef,
      onScroll: handleScroll,
      maskData: scrollMaskData,
      maskStyle: scrollMaskStyle,
    } = useBottomFollowingScroll(shouldRenderChildren, children);

    if (preview) {
      return null;
    }

    return (
      <CollapsibleContent
        data-reasoning-content="true"
        data-reasoning-content-variant={variant}
        data-testid={TID_CHAT_REASONING_CONTENT}
        forceMount={forceMount}
        className={className}
        {...props}
      >
        {shouldRenderChildren ? (
          <div className="pt-3">
            <div
              ref={scrollRef}
              className={cn(
                "max-h-60 space-y-2 overflow-auto text-ui-base text-foreground-subtlest",
                // CUA Group It has been provided clear ancestral boundaries; sub-thought continues to show that the left-wing line and scratching will form repeated levels.
                variant === "default" && "ml-2 border-border border-l pl-3.5",
              )}
              data-reasoning-scroll-mask={scrollMaskData}
              onScroll={handleScroll}
              style={scrollMaskStyle}
            >
              {/* Thinking before opening the block Radix content Requirements and compulsions forceMount,
                  content The first is already open The state, the height of the animation is unlikely to come from closed The state of transition, it looks like suddenly begins.
                  Here and the details of the tool remain consistent: CollapsibleContent Only responsible Presence/High animation, heavy content separately delayed discharge;
                  The distance is placed inside the animation content, avoiding closed At the end of the animation gap/padding The removal causes the end of the throwing.
                  The performance repair: thought The content may be very long and will be flowing added, after starting if it continues to go MessageResponse/Streamdown,
                  Every time chunk They will run Markdown Analysis and plugin rendering, the more words the more cards; here it is displayed in pure text and retain the shift lines. */}
              <div
                ref={contentRef}
                className="min-w-0 whitespace-pre-wrap break-words text-foreground-subtlest"
              >
                {children}
              </div>
            </div>
          </div>
        ) : null}
      </CollapsibleContent>
    );
  },
);

Reasoning.displayName = "Reasoning";
ReasoningTrigger.displayName = "ReasoningTrigger";
ReasoningContent.displayName = "ReasoningContent";
