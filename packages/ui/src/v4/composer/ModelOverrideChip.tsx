// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Removable inline chip showing an active `@model` per-message override in the composer.

import { memo } from "react";
import { SparklesIcon, XIcon } from "lucide-react";
import type { ComposerModelOverride } from "./modelMentionOverride.js";
import { cn } from "@/components/lib/utils.js";

export const ModelOverrideChip = memo(function ModelOverrideChip({
  override,
  onClear,
  className,
}: {
  override: ComposerModelOverride;
  onClear?: () => void;
  className?: string;
}) {
  return (
    <div
      data-testid="model-override-chip"
      data-provider-id={override.providerId}
      data-model-id={override.modelId}
      className={cn(
        "inline-flex max-w-xs items-center gap-1.5 rounded-lg border border-border bg-surface-subtle px-2 py-1 text-ui-xs text-foreground",
        className,
      )}
    >
      <SparklesIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
      <span className="truncate font-medium">
        @model {override.modelLabel}
      </span>
      <span className="truncate text-foreground-subtlest">
        · {override.providerLabel}
      </span>
      {onClear ? (
        <button
          type="button"
          onClick={onClear}
          aria-label={`Clear model override ${override.modelLabel}`}
          data-testid="model-override-clear"
          className="ml-0.5 rounded p-0.5 text-foreground-subtle hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <XIcon className="size-3" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
});
