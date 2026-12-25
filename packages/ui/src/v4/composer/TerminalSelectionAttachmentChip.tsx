// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3139: a terminal selection shown as its own inline chip in a sent message or the edit composer.
import { TerminalIcon, Trash2Icon } from "lucide-react";
import type { AttachmentHoverCardContentProps } from "@/components/ai-elements/attachments.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { TerminalSelectionComposerAttachment } from "@/lib/terminalSelectionContext.js";
import { ContextAttachmentPill } from "@/v4/composer/ContextAttachmentPill.js";

export function TerminalSelectionAttachmentChip({
  selections,
  contentAlign = "start",
  onRemove,
  onRemoveAll,
}: {
  selections: readonly TerminalSelectionComposerAttachment[];
  contentAlign?: AttachmentHoverCardContentProps["align"];
  onRemove?: (selection: TerminalSelectionComposerAttachment) => void;
  onRemoveAll?: () => void;
}) {
  const { intl } = useOrvletIntl();
  if (selections.length === 0) return null;
  const label = intl.formatMessage(
    { id: selections.length === 1 ? "chat.terminalSelections.one" : "chat.terminalSelections.many" },
    { count: String(selections.length) },
  );
  const removeLabel = intl.formatMessage({ id: "chat.terminalSelections.remove" });
  return (
    <ContextAttachmentPill
      contentAlign={contentAlign}
      icon={<TerminalIcon className="size-4 shrink-0 text-foreground-subtle" />}
      label={label}
      onRemoveAll={onRemoveAll}
      removeLabel={removeLabel}
    >
      {selections.map((selection, index) => (
        <div
          key={`${selection.terminalId}-${index}`}
          className="group/terminal-selection flex min-h-7 cursor-default gap-2 rounded-lg px-2 py-1 text-ui-base/relaxed text-foreground hover:bg-menu-hover"
          data-testid="terminal-selection-chip-row"
        >
          <TerminalIcon className="mt-1 size-4 shrink-0 text-foreground-subtle" />
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium">{selection.tabTitle || "Terminal"}</div>
            <div className="truncate font-mono text-ui-base text-foreground-subtle">
              {selection.terminalId || "unknown terminal"}
              {selection.clipped ? " · clipped" : ""}
            </div>
            <div className="line-clamp-3 whitespace-pre-wrap break-words font-mono text-ui-base text-foreground-subtlest">
              {selection.text}
            </div>
          </div>
          {onRemove ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="mt-0.5 size-5 shrink-0 rounded-sm text-foreground-subtle opacity-0 transition-opacity hover:text-foreground group-hover/terminal-selection:opacity-100"
              aria-label={removeLabel}
              title={removeLabel}
              onClick={(event) => {
                event.stopPropagation();
                onRemove(selection);
              }}
            >
              <Trash2Icon className="size-3.5" />
            </Button>
          ) : null}
        </div>
      ))}
    </ContextAttachmentPill>
  );
}
