// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { ChevronDownIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import {
  STREAMING_SEND_OPTIONS,
  type StreamingSendAction,
} from "@/v4/composer/streamingSendOptions.js";

export const TID_STREAMING_SEND_MENU = "composer-streaming-send-menu";

/** Chevron menu next to the send button while a reply streams: Steer, Queue, Interrupt (row 2102). */
export function StreamingSendMenu({
  disabled,
  onChoose,
  shortcuts,
}: {
  disabled?: boolean;
  onChoose: (action: StreamingSendAction) => void;
  /** The effective binding label of each action (rebindable in Settings); omitted when unbound. */
  shortcuts?: Partial<Record<StreamingSendAction, string>>;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          disabled={disabled}
          aria-label="Send options"
          data-testid={TID_STREAMING_SEND_MENU}
        >
          <ChevronDownIcon className="size-4" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        {STREAMING_SEND_OPTIONS.map((option) => (
          <DropdownMenuItem
            key={option.action}
            data-testid={`${TID_STREAMING_SEND_MENU}-${option.action}`}
            onSelect={() => onChoose(option.action)}
            className="flex-col items-start gap-0"
          >
            <span className="flex w-full items-center justify-between gap-3">
              <span className="font-medium">{option.label}</span>
              {shortcuts?.[option.action] ? (
                <kbd data-testid={`${TID_STREAMING_SEND_MENU}-${option.action}-shortcut`} className="text-ui-sm text-foreground-subtle">
                  {shortcuts[option.action]}
                </kbd>
              ) : null}
            </span>
            <span className="text-ui-sm text-foreground-subtle">{option.meaning}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
