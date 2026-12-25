import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  TID_CHAT_THOUGHT_LEVEL_SELECT_ITEM,
  TID_CHAT_THOUGHT_LEVEL_SELECT_TRIGGER,
  testId,
  type OrvletConfigOption,
  type OrvletProvider,
} from "@orvlet/shared";
import { BrainIcon, ChevronDownIcon } from "lucide-react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select.js";
import type { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  isCoarseTouchDevice,
  shouldRestoreChatInputFocusAfterPickerClose,
} from "@/lib/pickerFocus.js";
import {
  formatFixedThoughtLevelLabel,
  formatThoughtLevelTriggerLabel,
  getFixedThoughtLevelEntry,
  getThoughtLevelLabel,
  isNoThoughtLevel,
} from "@/chat-input-toolbar/thoughtLevelOptions.js";
import { RollingToolbarLabel } from "@/chat-input-toolbar/RollingToolbarLabel.js";
import { EffortSliderPopover } from "@/chat-input-toolbar/EffortSliderPopover.js";
import { buildEffortStops, effortBars } from "@/chat-input-toolbar/effortSliderModel.js";

type ThoughtLevelInteractionMode = "select" | "cycle" | "slider";

export function ThoughtLevelCycleControl({
  disabled,
  disabledReason,
  interactionMode = "select",
  indicatorClassName,
  intl,
  labelVisibilityClassName = "hidden @md/composer:inline-flex",
  option,
  provider,
  showInvalidCurrentValue = false,
  restoreFocusSelector = '[data-testid="chat-input"]',
  shortcutLabel,
  triggerClassName,
  triggerRef,
  open,
  onOpenChange,
  onCurrentValueCommit,
  onValueChange,
  modelDefaultLevel,
}: {
  disabled?: boolean;
  disabledReason?: string;
  interactionMode?: ThoughtLevelInteractionMode;
  indicatorClassName?: string;
  intl: ReturnType<typeof useOrvletIntl>["intl"];
  labelVisibilityClassName?: string;
  option: OrvletConfigOption;
  provider?: OrvletProvider;
  showInvalidCurrentValue?: boolean;
  restoreFocusSelector?: string | null;
  shortcutLabel?: string;
  triggerClassName?: string;
  triggerRef: RefObject<HTMLSpanElement | null>;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onCurrentValueCommit?: (value: string) => void;
  onValueChange: (value: string) => void;
  /** The model's declared default level, for the slider's "Reset to default" footer. */
  modelDefaultLevel?: string;
}) {
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const pendingCurrentValueCommitRef = useRef<string | null>(null);
  const [inlineLabelVisible, setInlineLabelVisible] = useState(true);

  const updateInlineLabelVisible = useCallback((element: HTMLSpanElement | null) => {
    if (!element) {
      return;
    }
    const style = window.getComputedStyle(element);
    const visible =
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      element.getClientRects().length > 0;
    setInlineLabelVisible(visible);
  }, []);

  // RAF-based debounce to coalesce resize events
  let rafId: number | null = null;
  const debouncedUpdateInlineLabelVisible = () => {
    if (rafId !== null) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      updateInlineLabelVisible(labelRef.current);
    });
  };

  const entries = option.type === "select" ? (option.options ?? []) : [];

  const selectedEntryIndex = entries.findIndex((entry) => entry.value === option.currentValue);
  const currentValueIsValid = selectedEntryIndex >= 0;
  const shouldShowInvalidCurrentValue =
    showInvalidCurrentValue &&
    !currentValueIsValid &&
    Boolean(String(option.currentValue ?? "").trim());
  const currentIndex = Math.max(0, selectedEntryIndex);
  const currentEntry = entries[currentIndex] ?? entries[0];
  // Exactly one declared level: nothing to choose, but the level is still shown as a fixed
  // state (specs/composer-controls.md). The sole entry is the effective value for display
  // even when the composer has not stored a choice; nothing is ever committed from it.
  const isFixedThoughtLevel = getFixedThoughtLevelEntry(option) !== null;

  const currentLabel = shouldShowInvalidCurrentValue
    ? formatThoughtLevelTriggerLabel(intl, String(option.currentValue))
    : (currentValueIsValid || isFixedThoughtLevel) && currentEntry
      ? formatThoughtLevelTriggerLabel(
          intl,
          getThoughtLevelLabel(intl, provider, option, currentEntry),
        )
      : intl.formatMessage({ id: "chat.toolbar.thoughtLevel.placeholder" });
  const fixedLevelLabel = shouldShowInvalidCurrentValue
    ? String(option.currentValue)
    : currentEntry
      ? getThoughtLevelLabel(intl, provider, option, currentEntry)
      : null;
  const fixedAccessibleLabel =
    isFixedThoughtLevel && fixedLevelLabel !== null
      ? formatFixedThoughtLevelLabel(intl, fixedLevelLabel)
      : null;
  const tooltipTitle = intl.formatMessage({
    id: "chat.toolbar.thoughtLevel.tooltip",
  });
  const effectiveTooltipTitle =
    disabledReason ?? (inlineLabelVisible ? tooltipTitle : currentLabel);

  useEffect(() => {
    const labelElement = labelRef.current;
    if (!labelElement) {
      return;
    }

    updateInlineLabelVisible(labelElement);

    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            debouncedUpdateInlineLabelVisible();
          });
    observer?.observe(labelElement);
    if (labelElement.parentElement) {
      observer?.observe(labelElement.parentElement);
    }
    window.addEventListener("resize", debouncedUpdateInlineLabelVisible);

    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", debouncedUpdateInlineLabelVisible);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [currentLabel, labelVisibilityClassName]);

  // The configuration order is no longer guaranteed to be sorted, and closed items may appear anywhere; only count the non-closed items before the current item.
  // Unselected/failed and closed values always have zero progress, and the absence of a selection cannot be reflected at the first level.
  const thinkingEntries = entries.filter((entry) => !isNoThoughtLevel(entry));
  const activeDotCount =
    (!currentValueIsValid && !isFixedThoughtLevel) || !currentEntry || isNoThoughtLevel(currentEntry)
      ? 0
      : thinkingEntries.indexOf(currentEntry) + 1;
  // Bars on the pill show the level at a glance; the costliest levels are warm (specs/effort-slider.md).
  const effortStops = buildEffortStops(
    entries.map((entry) => ({ value: entry.value, label: getThoughtLevelLabel(intl, provider, option, entry) })),
  );
  const bars =
    activeDotCount === 0 ? { lit: 0, total: Math.max(1, thinkingEntries.length) } : effortBars(effortStops, currentEntry?.value ?? "");
  const barsCostly = effortStops.find((stop) => stop.value === currentEntry?.value)?.costly === true;

  // A model with a single level offers nothing to choose; it renders the fixed state below
  // instead of disappearing. Only a model with no levels at all renders nothing here.
  if (option.type !== "select" || entries.length === 0 || !currentEntry) {
    return null;
  }

  const handleClick = () => {
    const nextIndex = !currentValueIsValid ? 0 : (currentIndex + 1) % entries.length;
    const nextEntry = entries[nextIndex];
    if (!nextEntry) {
      return;
    }
    onValueChange(nextEntry.value);
  };

  const armCurrentValueCommit = (value: string) => {
    if (!onCurrentValueCommit || value !== String(option.currentValue)) {
      return;
    }
    pendingCurrentValueCommitRef.current = value;
    // Radix's typeahead space does not perform selection; it is only actually closed within the same round of interaction.
    // When Select commits its current value, the unclaimed keyboard intent is deleted in a microtask.
    queueMicrotask(() => {
      if (pendingCurrentValueCommitRef.current === value) {
        pendingCurrentValueCommitRef.current = null;
      }
    });
  };

  const handleSelectOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      pendingCurrentValueCommitRef.current = null;
    } else {
      const committedValue = pendingCurrentValueCommitRef.current;
      pendingCurrentValueCommitRef.current = null;
      if (committedValue) {
        onCurrentValueCommit?.(committedValue);
      }
    }
    onOpenChange?.(nextOpen);
  };

  const triggerContent = (
    <>
      <BrainIcon
        className={cn(
          "pointer-events-none size-4 text-current",
          // "inline-flex @lg/composer:hidden",
        )}
      />
      {!isFixedThoughtLevel && bars.total >= 2 ? (
        <span
          className={cn("items-end gap-px self-stretch py-0.5", "hidden @sm/composer:inline-flex @2xl/composer:hidden")}
          aria-hidden="true"
          data-effort-bars={`${bars.lit}/${bars.total}`}
        >
          {Array.from({ length: bars.total }, (_, position) => (
            <span
              key={position}
              className={cn(
                "w-0.5 rounded-full transition-colors duration-300",
                position < bars.lit ? (barsCostly ? "bg-warning" : "bg-foreground-subtle") : "bg-current/15",
              )}
              style={{ height: `${40 + ((position + 1) / Math.max(1, bars.total)) * 60}%` }}
            />
          ))}
        </span>
      ) : null}
      <span ref={labelRef} className={cn("min-w-0 whitespace-nowrap", labelVisibilityClassName)}>
        <RollingToolbarLabel label={currentLabel} />
      </span>
    </>
  );

  if (isFixedThoughtLevel) {
    return (
      <ControlHintTooltip title={fixedAccessibleLabel ?? effectiveTooltipTitle} triggerRef={triggerRef}>
        <span
          className="inline-flex h-7 cursor-default items-center gap-1 rounded-lg px-1.5 py-1.5 text-ui-sm text-foreground-subtlest @max-sm/composer:size-7 @max-sm/composer:justify-center @max-sm/composer:p-0"
          aria-disabled="true"
          aria-label={fixedAccessibleLabel ?? currentLabel}
          data-thought-level-fixed="true"
          data-testid={TID_CHAT_THOUGHT_LEVEL_SELECT_TRIGGER}
        >
          {/* One declared level: show it as a fixed state, never as a menu with one item. */}
          {triggerContent}
        </span>
      </ControlHintTooltip>
    );
  }

  if (interactionMode === "slider") {
    return (
      <ControlHintTooltip title={effectiveTooltipTitle} shortcut={shortcutLabel} triggerRef={triggerRef}>
        <span className="inline-flex">
          <EffortSliderPopover
            entries={entries.map((entry) => ({ value: entry.value, label: getThoughtLevelLabel(intl, provider, option, entry) }))}
            currentValue={String(option.currentValue)}
            modelDefault={modelDefaultLevel}
            disabled={disabled}
            trigger={triggerContent}
            triggerTestId={TID_CHAT_THOUGHT_LEVEL_SELECT_TRIGGER}
            triggerClassName={triggerClassName}
            ariaLabel={currentLabel}
            open={open}
            onOpenChange={onOpenChange}
            onValueChange={onValueChange}
          />
        </span>
      </ControlHintTooltip>
    );
  }

  if (interactionMode === "select") {
    return (
      <Select
        open={open}
        onOpenChange={handleSelectOpenChange}
        value={String(option.currentValue)}
        onValueChange={(value) => {
          // Radix Select Unreadered values, such as emitted empty values, may be issued when controlled values are competing with sub-register;
          // Directly thrown will be called by the user as a user switching archive. only accepted rendered entries The value.
          if (!entries.some((entry) => entry.value === value)) {
            return;
          }
          onValueChange(value);
        }}
        disabled={disabled}
      >
        <ControlHintTooltip
          title={effectiveTooltipTitle}
          shortcut={shortcutLabel}
          triggerRef={triggerRef}
        >
          <SelectTrigger
            variant="ghost"
            size="default"
            indicator={
              <ChevronDownIcon
                className={cn(
                  "pointer-events-none size-3.5 text-foreground-subtle",
                  indicatorClassName,
                )}
              />
            }
            className={cn("gap-1 rounded-lg px-1.5 py-1.5 text-ui-base", triggerClassName)}
            aria-label={currentLabel}
            data-chat-toolbar-popover-trigger="true"
            data-testid={TID_CHAT_THOUGHT_LEVEL_SELECT_TRIGGER}
          >
            {triggerContent}
          </SelectTrigger>
        </ControlHintTooltip>
        <SelectContent
          position="popper"
          side="top"
          align="start"
          sideOffset={4}
          collisionPadding={8}
          onCloseAutoFocus={(event) => {
            if (!restoreFocusSelector) {
              // Automations No chat entrance box can be restored; save Radix the behavior,
              // Let the keyboard focus return to the trigger instead of preventDefault After falling body.
              return;
            }
            event.preventDefault();
            if (
              !shouldRestoreChatInputFocusAfterPickerClose({
                isCoarseTouchDevice: isCoarseTouchDevice(),
              })
            ) {
              return;
            }
            const input = document.querySelector<HTMLElement>(restoreFocusSelector);
            input?.focus();
          }}
        >
          {entries.map((entry) => (
            <SelectItem
              key={entry.value}
              value={entry.value}
              onClick={onCurrentValueCommit ? () => armCurrentValueCommit(entry.value) : undefined}
              onPointerUp={
                onCurrentValueCommit
                  ? (event) => {
                      if (event.button === 0 && event.pointerType === "mouse") {
                        armCurrentValueCommit(entry.value);
                      }
                    }
                  : undefined
              }
              onKeyDown={
                onCurrentValueCommit
                  ? (event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        armCurrentValueCommit(entry.value);
                      }
                    }
                  : undefined
              }
              data-testid={testId(TID_CHAT_THOUGHT_LEVEL_SELECT_ITEM, entry.value)}
            >
              <span className="first-letter:uppercase">
                {getThoughtLevelLabel(intl, provider, option, entry)}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  }

  return (
    <ControlHintTooltip
      title={effectiveTooltipTitle}
      shortcut={shortcutLabel}
      triggerRef={triggerRef}
    >
      <Button
        type="button"
        variant="ghost"
        size="default"
        disabled={disabled}
        data-chat-toolbar-popover-trigger="true"
        data-testid={TID_CHAT_THOUGHT_LEVEL_SELECT_TRIGGER}
        className={cn("gap-1 rounded-lg px-1.5 py-1.5 text-ui-base", triggerClassName)}
        aria-label={currentLabel}
        onClick={handleClick}
      >
        {triggerContent}
      </Button>
    </ControlHintTooltip>
  );
}
