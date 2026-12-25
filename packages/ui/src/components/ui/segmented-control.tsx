// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { ReactNode } from "react";
import { ToggleGroup } from "radix-ui";
import { cn } from "../lib/utils.js";

export interface SegmentedControlOption<T extends string> {
  value: T;
  label: ReactNode;
  title?: string;
  disabled?: boolean;
  testId?: string;
}

/**
 * Small exclusive choice (Light/Dark, Allow/Deny/Reset). The selected segment is the control's state, so a value
 * read back from a device is shown by passing it as `value`; a segment cannot be cleared by pressing it again.
 */
export function SegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  label,
  className,
  itemClassName,
  testId,
  dataAttributes,
}: {
  value: T | null | undefined;
  onValueChange: (value: T) => void;
  options: readonly SegmentedControlOption<T>[];
  /** Accessible name of the group. */
  label: string;
  className?: string;
  /** Optional class override merged onto each segment button (via `cn`). */
  itemClassName?: string;
  testId?: string;
  dataAttributes?: Record<`data-${string}`, string | undefined>;
}) {
  return (
    <ToggleGroup.Root
      type="single"
      value={value ?? ""}
      onValueChange={(next) => {
        if (next) onValueChange(next as T);
      }}
      aria-label={label}
      data-slot="segmented-control"
      data-testid={testId}
      {...dataAttributes}
      className={cn(
        "inline-flex h-7 items-center gap-0.5 rounded-lg border border-control-border bg-sidebar p-0.5 dark:bg-input",
        className,
      )}
    >
      {options.map((option) => (
        <ToggleGroup.Item
          key={option.value}
          value={option.value}
          title={option.title}
          disabled={option.disabled}
          data-testid={option.testId}
          className={cn(
            "h-6 rounded-md border border-transparent px-2.5 text-ui-sm text-foreground-subtle transition-colors hover:text-foreground focus-visible:relative focus-visible:z-10 focus-visible:outline-offset-0 disabled:text-foreground-subtlest data-[state=on]:border-input-border data-[state=on]:bg-card data-[state=on]:font-medium data-[state=on]:text-foreground data-[state=on]:shadow-xs dark:data-[state=on]:border-input-border-hover dark:data-[state=on]:bg-card-selected dark:data-[state=on]:[box-shadow:none]",
            itemClassName,
          )}
        >
          {option.label}
        </ToggleGroup.Item>
      ))}
    </ToggleGroup.Root>
  );
}
