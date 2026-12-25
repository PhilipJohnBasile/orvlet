// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The thinking-level control as a slider over the model's declared levels (specs/effort-slider.md, row 2103):
// each level is labelled, the costliest levels are warm with a cost caption, and a footer resets to the
// model's default. The trigger keeps the composer's brain icon, bars and label.
import { useId, type ReactNode } from "react";
import { ChevronDownIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  buildEffortStops,
  resetValue,
  stopIndexOf,
  type EffortLevelEntry,
} from "@/chat-input-toolbar/effortSliderModel.js";

export function EffortSliderPopover({
  entries,
  currentValue,
  modelDefault,
  disabled,
  trigger,
  triggerTestId,
  triggerClassName,
  ariaLabel,
  open,
  onOpenChange,
  onValueChange,
}: {
  entries: readonly EffortLevelEntry[];
  currentValue: string;
  /** The model's declared default level, when it has one. */
  modelDefault?: string;
  disabled?: boolean;
  trigger: ReactNode;
  triggerTestId: string;
  triggerClassName?: string;
  ariaLabel: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onValueChange: (value: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const id = useId();
  const stops = buildEffortStops(entries);
  const index = stopIndexOf(stops, currentValue);
  const current = index >= 0 ? stops[index] : undefined;
  const reset = resetValue(stops, modelDefault);
  return (
    <Popover {...(open !== undefined ? { open } : {})} {...(onOpenChange ? { onOpenChange } : {})}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="default"
          disabled={disabled}
          data-chat-toolbar-popover-trigger="true"
          data-testid={triggerTestId}
          aria-label={ariaLabel}
          className={cn("gap-1 rounded-lg px-1.5 py-1.5 text-ui-base", triggerClassName)}
        >
          {trigger}
          <ChevronDownIcon className="pointer-events-none hidden size-3.5 text-foreground-subtle @xl/composer:block" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-64 gap-2" data-testid="effort-slider">
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor={id} className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "chat.effortSlider.title" })}
          </label>
          <span className={cn("text-ui-base", current?.costly ? "text-warning" : "text-foreground-subtle")} data-testid="effort-slider-value">
            {current?.label ?? intl.formatMessage({ id: "chat.toolbar.thoughtLevel.placeholder" })}
          </span>
        </div>
        <input
          id={id}
          type="range"
          min={0}
          max={Math.max(0, stops.length - 1)}
          step={1}
          value={Math.max(0, index)}
          aria-valuetext={current?.label}
          className={cn("w-full", current?.costly ? "accent-warning" : "accent-success")}
          onChange={(event) => {
            const stop = stops[Number(event.target.value)];
            if (stop) onValueChange(stop.value);
          }}
        />
        <ol className="flex justify-between gap-1 text-ui-xs" aria-hidden="true">
          {stops.map((stop) => (
            <li key={stop.value} className={cn("min-w-0 flex-1 truncate text-center", stop.costly ? "text-warning" : "text-foreground-subtle", stop.value === currentValue && "font-medium")}>
              {stop.label}
            </li>
          ))}
        </ol>
        {current?.costly ? (
          <p className="text-ui-sm text-warning" data-testid="effort-slider-cost">
            {intl.formatMessage({ id: "chat.effortSlider.costCaption" })}
          </p>
        ) : null}
        {reset !== undefined ? (
          <div className="flex justify-end border-t border-border pt-2">
            <Button type="button" variant="ghost" size="sm" disabled={currentValue === reset} onClick={() => onValueChange(reset)} data-testid="effort-slider-reset">
              {intl.formatMessage({ id: "chat.effortSlider.reset" })}
            </Button>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
