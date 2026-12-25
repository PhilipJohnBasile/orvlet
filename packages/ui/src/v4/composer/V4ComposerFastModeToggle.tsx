import { ChevronDownIcon, Zap } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { COMPOSER_COLLAPSE_PRIORITY } from "@/prompt-editor/composerCollapsePriority.js";
import type { TaskServiceTierSelection } from "@orvlet/shared/orvlet-protocol-v4";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";

export interface V4ComposerFastModeToggleProps {
  selection: TaskServiceTierSelection;
  choices: ReadonlyArray<{
    value: TaskServiceTierSelection;
    label: string;
    disabled?: boolean;
  }>;
  disabled: boolean;
  onSelectionChange: (selection: TaskServiceTierSelection) => void;
}

/**
 * Selects a task-local processing tier without changing saved provider request options.
 * The default ("inherit", the provider's own setting) shows only the icon; a chosen tier shows its
 * name, which collapses with the other toolbar labels (specs/composer-controls.md).
 */
export function V4ComposerFastModeToggle({
  selection,
  choices,
  disabled,
  onSelectionChange,
}: V4ComposerFastModeToggleProps) {
  const selectionIsAvailable = choices.some((choice) => choice.value === selection && !choice.disabled);
  // Unavailable tiers are listed disabled with their reason; a saved choice that is no longer
  // listed at all is shown as unavailable.
  const displayedChoices = choices.some((choice) => choice.value === selection)
    ? choices
    : [...choices, { value: selection, label: "Saved choice unavailable", disabled: true }];
  const selectedLabel =
    displayedChoices.find((choice) => choice.value === selection)?.label ?? "Provider setting";
  const isDefault = selection === "inherit" && selectionIsAvailable;

  return (
    <Select
      value={selection}
      onValueChange={(value) => onSelectionChange(value as TaskServiceTierSelection)}
      disabled={disabled}
    >
      <SelectTrigger
        variant="ghost"
        size="default"
        className={cn(
          "group/tier h-7 w-auto gap-1 rounded-lg text-ui-sm text-foreground-subtle data-[composer-compact=true]:w-7 data-[composer-compact=true]:justify-center data-[composer-compact=true]:px-0",
          isDefault ? "w-7 justify-center px-0" : "px-2",
        )}
        aria-label="Processing tier"
        title={`Processing tier: ${selectedLabel}. Choose the processing tier for this task. Provider settings stay unchanged. Priority may cost more. Availability and pricing depend on your provider; faster responses are not guaranteed.`}
        data-testid="v4-composer-fast-mode"
        data-composer-collapse-priority={isDefault ? undefined : COMPOSER_COLLAPSE_PRIORITY.processingTier}
        indicator={
          <ChevronDownIcon
            className={cn(
              "pointer-events-none size-3.5 text-foreground-subtle group-data-[composer-compact=true]/tier:hidden",
              isDefault && "hidden",
            )}
          />
        }
      >
        <Zap className="size-3.5 shrink-0" aria-hidden="true" />
        {/* Kept in the DOM when hidden so the trigger's text and the menu value stay in sync. */}
        <span
          className={cn(
            "whitespace-nowrap group-data-[composer-compact=true]/tier:sr-only",
            isDefault && "sr-only",
          )}
        >
          <SelectValue />
        </span>
      </SelectTrigger>
      <SelectContent>
        <p className="max-w-64 px-2 py-1.5 text-ui-xs text-muted-foreground">
          Priority may cost more. Availability and pricing depend on your provider; faster responses
          are not guaranteed.
        </p>
        {displayedChoices.map((choice) => (
          <SelectItem key={choice.value} value={choice.value} disabled={choice.disabled}>
            {choice.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
