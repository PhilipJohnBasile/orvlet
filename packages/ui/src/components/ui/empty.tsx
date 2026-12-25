// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/utils.js";

/**
 * One calm empty-state recipe (specs/clean-pro-ui.md phase 4c): an optional icon tile, a title, a short
 * description and an optional action, centered and wrapped. Layout pattern only; wording stays English product copy.
 */
function Empty({
  icon,
  title,
  description,
  action,
  align = "start",
  className,
  ...props
}: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  align?: "start" | "center";
} & Omit<ComponentProps<"div">, "title">) {
  const centered = align === "center";
  return (
    <div
      data-slot="empty"
      className={cn(
        "flex w-full flex-col gap-3 py-6",
        centered ? "items-center justify-center px-6 text-center text-balance" : "items-start justify-start px-0 text-left",
        className,
      )}
      {...props}
    >
      {icon ? (
        <div
          data-slot="empty-icon"
          aria-hidden="true"
          className="flex size-9 items-center justify-center rounded-lg bg-surface text-foreground-subtle [&_svg:not([class*='size-'])]:size-4"
        >
          {icon}
        </div>
      ) : null}
      <div className="flex max-w-[70ch] flex-col gap-1">
        <p data-slot="empty-title" className="text-ui-base font-medium text-foreground">{title}</p>
        {description ? <p data-slot="empty-description" className="text-ui-sm text-foreground-subtle">{description}</p> : null}
      </div>
      {action ? (
        <div
          data-slot="empty-action"
          className={cn("flex flex-wrap items-center gap-2", centered ? "justify-center" : "justify-start")}
        >
          {action}
        </div>
      ) : null}
    </div>
  );
}

export { Empty };
