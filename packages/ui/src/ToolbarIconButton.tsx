// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Ghost icon button for toolbars (specs/clean-pro-ui.md phase 4): the verb is the accessible name and
// the tooltip, so replacing a text button with an icon never removes its label.
import type { ComponentProps, ReactNode } from "react";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";

export interface ToolbarIconButtonProps extends Omit<ComponentProps<typeof Button>, "children" | "aria-label" | "title"> {
  /** The verb: accessible name and tooltip text. */
  label: string;
  /** Longer tooltip text when the verb needs context; the accessible name stays the label. */
  hint?: string | undefined;
  /** Tooltip hint when the button is disabled for a reason the person can act on. */
  disabledLabel?: string | undefined;
  shortcut?: string | undefined;
  icon: ReactNode;
}

export function ToolbarIconButton({ label, hint, disabledLabel, shortcut, icon, variant = "ghost-muted", size = "icon-md", disabled, ...props }: ToolbarIconButtonProps) {
  return (
    <ControlHintTooltip standalone title={disabled && disabledLabel ? disabledLabel : (hint ?? label)} {...(shortcut ? { shortcut } : {})} side="bottom">
      {/* A disabled button receives no pointer events, so the reason is also its native title. */}
      <Button type="button" variant={variant} size={size} aria-label={label} disabled={disabled} {...(disabled && disabledLabel ? { title: disabledLabel } : {})} {...props}>
        {icon}
      </Button>
    </ControlHintTooltip>
  );
}
