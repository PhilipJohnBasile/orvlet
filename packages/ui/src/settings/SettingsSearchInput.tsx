import { Search, X } from "lucide-react";
import type { ComponentProps } from "react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";

export function SettingsSearchInput({
  className,
  clearLabel = "Clear search",
  clearTestId,
  containerClassName,
  onClear,
  ...props
}: ComponentProps<typeof Input> & {
  clearLabel?: string;
  clearTestId?: string;
  containerClassName?: string;
  onClear?: () => void;
}) {
  const canClear = Boolean(onClear && props.value && !props.disabled);
  const resolvedAriaLabel =
    props["aria-label"] ??
    (props["aria-labelledby"]
      ? undefined
      : props.placeholder?.replace(/(?:…|\.{3})$/u, "").trim() || undefined);

  return (
    <div className={cn("relative", containerClassName)}>
      <Search
        className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-foreground-subtle"
        aria-hidden="true"
      />
      <Input
        {...props}
        aria-label={resolvedAriaLabel}
        type="search"
        size="lg"
        className={cn(
          "h-9 rounded-lg pl-9 placeholder:text-foreground-subtlest [&::-webkit-search-cancel-button]:appearance-none",
          canClear && "pr-9",
          className,
        )}
      />
      {canClear ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="absolute right-1 top-1/2 -translate-y-1/2 text-foreground-subtle"
          aria-label={clearLabel}
          data-testid={clearTestId}
          onClick={onClear}
        >
          <X className="size-3.5" aria-hidden="true" />
        </Button>
      ) : null}
    </div>
  );
}
