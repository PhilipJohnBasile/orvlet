// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// PR label pill with hover/focus description tooltip when the forge supplies a description
// (specs/forge-files-worktree-dx.md, DESIGN.md semantic tokens).
import type { ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip.js";
import { cn } from "@/components/lib/utils.js";

export interface PrLabelData {
  name: string;
  color?: string | null;
  description?: string | null;
}

const HEX_COLOR_RE = /^#?([0-9a-f]{6})$/iu;

export function normalizePrLabelHexColor(color: string | null | undefined): string | null {
  if (!color) return null;
  const match = HEX_COLOR_RE.exec(color.trim());
  return match ? `#${match[1]!.toLowerCase()}` : null;
}

export function PrLabelPill({
  label,
  className,
  focusable = true,
  trailing,
}: {
  label: PrLabelData;
  className?: string;
  focusable?: boolean;
  trailing?: ReactNode;
}) {
  const description = label.description?.trim() || null;
  const hexColor = normalizePrLabelHexColor(label.color);
  const pill = (
    <span
      data-testid="pr-label-pill"
      data-label-name={label.name}
      data-has-description={description ? "true" : "false"}
      tabIndex={focusable && description ? 0 : undefined}
      title={description ?? undefined}
      className={cn(
        "inline-flex max-w-44 shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface px-2 py-0.5 text-ui-xs font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
    >
      {hexColor ? (
        <span
          aria-hidden="true"
          data-testid="pr-label-color-dot"
          className="size-2 shrink-0 rounded-full border border-border"
          style={{ backgroundColor: hexColor }}
        />
      ) : null}
      <span className="truncate">{label.name}</span>
      {description ? <span className="sr-only">: {description}</span> : null}
      {trailing}
    </span>
  );

  if (!description) return pill;

  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>{pill}</TooltipTrigger>
        <TooltipContent data-testid="pr-label-tooltip">{description}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
