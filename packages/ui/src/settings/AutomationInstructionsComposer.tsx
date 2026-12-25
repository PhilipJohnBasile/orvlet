import {
  useCallback,
  useLayoutEffect,
  useRef,
  type ComponentProps,
  type InputEvent,
  type ReactNode,
} from "react";
import { cn } from "@/components/lib/utils.js";

const AUTOMATION_INSTRUCTIONS_MIN_HEIGHT_PX = 116;
const AUTOMATION_INSTRUCTIONS_MAX_HEIGHT_PX = 156;

interface AutomationInstructionsComposerProps {
  invalid?: boolean;
  children: ReactNode;
}

/**
 * Unified interaction for the trigger below Instructions.
 * Time forms previously used hover, focus-within and different border radii to maintain the active state,
 * causing the same function to appear as capsules in both automation categories with inconsistent corner radius and open background.
 * Use rem units to avoid fixed pixels compressing the text line box after interface font-size adjustments.
 */
export const AUTOMATION_INSTRUCTIONS_TOOLBAR_TRIGGER_CLASSNAME =
  "h-7 rounded-full text-ui-base font-normal leading-5 text-foreground-subtle hover:bg-hover hover:text-foreground aria-expanded:bg-hover aria-expanded:text-foreground";

/**
 * The input content on both the scheduled and free-time settings pages uniformly uses a 14px font size.
 * Both pages keep the same font size for the title, scale and Instructions; some hour-shift branches still fall back to 12px.
 */
export const AUTOMATION_FORM_INPUT_TYPOGRAPHY_CLASSNAME = "text-ui-base leading-5";

/**
 * Shared Instructions input component for Automations.
 * The textarea handles input itself; the parent class only provides the toolbar surface level.
 * The surface level and the overall Input unified status port live here, and the caller only provides field status and toolbar content.
 */
export function AutomationInstructionsComposer({
  invalid = false,
  children,
}: AutomationInstructionsComposerProps) {
  return (
    <div
      data-invalid={invalid || undefined}
      className="flex min-h-39 flex-col overflow-hidden rounded-xl border-0 bg-surface @container/composer"
    >
      {children}
    </div>
  );
}

export function AutomationInstructionsTextarea({
  rows = 5,
  onInput,
  value,
  ...props
}: Omit<ComponentProps<"textarea">, "className" | "ref">) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastAutomaticHeightRef = useRef<number | null>(null);
  const resizeToContent = useCallback((textarea: HTMLTextAreaElement) => {
    const currentHeight = Number.parseFloat(textarea.style.height);
    const lastAutomaticHeight = lastAutomaticHeightRef.current;
    const hasManualHeight =
      lastAutomaticHeight !== null &&
      Number.isFinite(currentHeight) &&
      Math.abs(currentHeight - lastAutomaticHeight) > 1;
    const contentHeight = textarea.scrollHeight;

    // Auto-increment unconditionally overrides every entry's height, so the height the user set by dragging is lost immediately.
    // When the manual height does not match the previous automatic height, keep internal scrolling only and stop overriding the user's chosen size.
    if (hasManualHeight) {
      textarea.style.overflowY = contentHeight > currentHeight ? "auto" : "hidden";
      return;
    }

    // Keep auto-expanding while no manual drag has occurred: short content returns 116px; content over 7 lines is capped at 156px.
    // Longer content only scrolls within the original area.
    textarea.style.height = `${AUTOMATION_INSTRUCTIONS_MIN_HEIGHT_PX}px`;
    const automaticHeight = Math.min(
      Math.max(contentHeight, AUTOMATION_INSTRUCTIONS_MIN_HEIGHT_PX),
      AUTOMATION_INSTRUCTIONS_MAX_HEIGHT_PX,
    );
    textarea.style.height = `${automaticHeight}px`;
    lastAutomaticHeightRef.current = automaticHeight;
    textarea.style.overflowY =
      contentHeight > AUTOMATION_INSTRUCTIONS_MAX_HEIGHT_PX ? "auto" : "hidden";
  }, []);

  useLayoutEffect(() => {
    if (textareaRef.current) {
      resizeToContent(textareaRef.current);
    }
  }, [resizeToContent, value]);

  const handleInput = (event: InputEvent<HTMLTextAreaElement>) => {
    resizeToContent(event.currentTarget);
    onInput?.(event);
  };

  return (
    <textarea
      {...props}
      ref={textareaRef}
      value={value}
      rows={rows}
      onInput={handleInput}
      className={cn(
        "h-29 min-h-29 max-h-39 shrink-0 resize-none overflow-y-hidden rounded-xl border border-input-border bg-input p-3 text-foreground outline-none transition-colors placeholder:text-ui-base placeholder:text-foreground-subtlest hover:border-input-border-hover focus:border-input-border-focused focus:bg-input-focused focus:outline-none aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20",
        AUTOMATION_FORM_INPUT_TYPOGRAPHY_CLASSNAME,
      )}
    />
  );
}

export function AutomationInstructionsToolbar({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-0 p-1.5 sm:h-10 sm:flex-nowrap">
      {children}
    </div>
  );
}
