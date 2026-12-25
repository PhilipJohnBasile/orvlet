// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/utils.js";

const WIDTHS = {
  /** Reading and form pages: settings, marketplace. */
  reading: "max-w-3xl",
  /** Tables and lists with side detail: automations, models. */
  wide: "max-w-5xl",
  /** Boards and canvases use the whole column. */
  full: "max-w-none",
} as const;

/**
 * The one page recipe for full-page destinations (DESIGN.md "Shell and pages"): the same title origin, content width
 * and section rhythm everywhere. Prose inside a page is capped with `PAGE_PROSE_CLASS`.
 */
function PageShell({
  title,
  description,
  actions,
  width = "reading",
  className,
  children,
  ...props
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  width?: keyof typeof WIDTHS;
  children: ReactNode;
} & Omit<ComponentProps<"div">, "title">) {
  return (
    <div
      data-slot="page-shell"
      className={cn("flex w-full min-w-0 flex-col gap-6 px-8 py-6", WIDTHS[width], className)}
      {...props}
    >
      {title || actions ? (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1">
            {title ? <h1 className="text-ui-xl font-semibold text-foreground">{title}</h1> : null}
            {description ? <p className={cn(PAGE_PROSE_CLASS, "text-ui-base leading-6 text-foreground-subtle")}>{description}</p> : null}
          </div>
          {actions ? <div className="flex min-w-0 max-w-full shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </div>
  );
}

/** Prose measure cap (about 70 characters) for helper and intro copy on pages. */
const PAGE_PROSE_CLASS = "max-w-[70ch]";

/** A page section: a `text-ui-lg font-medium` heading, optional short helper text, then hairline rows. */
function PageSection({
  title,
  description,
  actions,
  dividers = true,
  className,
  children,
  ...props
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  /** Separate child rows with 1px hairlines. Set `false` for form-row groups that already render bordered controls. */
  dividers?: boolean;
  children?: ReactNode;
} & Omit<ComponentProps<"section">, "title">) {
  return (
    <section data-slot="page-section" className={cn("flex min-w-0 flex-col gap-3", className)} {...props}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className="text-ui-lg font-medium text-foreground">{title}</h2>
          {description ? <p className={cn(PAGE_PROSE_CLASS, "text-ui-sm text-foreground-subtle")}>{description}</p> : null}
        </div>
        {actions ? <div className="flex min-w-0 max-w-full shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      {children ? (
        <div
          className={
            dividers
              ? "flex min-w-0 flex-col divide-y divide-border border-y border-border"
              : "flex min-w-0 flex-col gap-2.5 border-t border-border pt-3"
          }
        >
          {children}
        </div>
      ) : null}
    </section>
  );
}

/**
 * Flat settings rows (DESIGN.md "Page shell"): an optional heading and actions, then rows separated by 1px hairlines.
 * No outer border, no card fill and no rule above the first or below the last row, so it can sit inside a page or a
 * form without stacking boxes. Use `SectionRow` for padded rows; any other child is separated the same way.
 */
function SectionRows({
  title,
  description,
  actions,
  className,
  children,
  ...props
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
} & Omit<ComponentProps<"div">, "title">) {
  const hasHeader = Boolean(title || description || actions);
  return (
    <div data-slot="section-rows" className={cn("flex min-w-0 flex-col gap-2", className)} {...props}>
      {hasHeader ? (
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 flex-col gap-0.5">
            {title ? <h3 className="text-ui-base font-medium text-foreground">{title}</h3> : null}
            {description ? <p className={cn(PAGE_PROSE_CLASS, "text-ui-sm text-foreground-subtle")}>{description}</p> : null}
          </div>
          {actions ? <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-2">{actions}</div> : null}
        </div>
      ) : null}
      <div data-slot="section-rows-body" className="flex min-w-0 flex-col divide-y divide-border">
        {children}
      </div>
    </div>
  );
}

/** One padded row inside `SectionRows`. Stacks its content by default; pass layout classes to lay it out in a line. */
function SectionRow({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="section-row" className={cn("flex min-w-0 flex-col gap-1.5 py-3", className)} {...props} />;
}

export { PageShell, PageSection, SectionRows, SectionRow, PAGE_PROSE_CLASS };
