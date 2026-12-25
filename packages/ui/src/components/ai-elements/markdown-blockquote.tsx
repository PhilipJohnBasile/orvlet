"use client";

import { useState, type ComponentProps, type ComponentType } from "react";
import { CircleAlertIcon, InfoIcon, LightbulbIcon, MessageSquareTextIcon, TriangleAlertIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { MARKDOWN_ALERT_TYPES, type MarkdownAlertType } from "@/lib/githubAlertRehypePlugin.js";

export type MarkdownBlockquoteProps = ComponentProps<"blockquote"> & {
  node?: unknown;
  /** Set by githubAlertRehypePlugin when the quote opens with a GitHub alert marker (row 2245). */
  "data-markdown-alert"?: string;
};

interface AlertPresentation {
  title: string;
  icon: ComponentType<{ className?: string }>;
  borderClassName: string;
  titleClassName: string;
}

const ALERT_PRESENTATIONS: Record<MarkdownAlertType, AlertPresentation> = {
  note: { title: "Note", icon: InfoIcon, borderClassName: "border-icon-blue", titleClassName: "text-icon-blue" },
  tip: { title: "Tip", icon: LightbulbIcon, borderClassName: "border-success", titleClassName: "text-success" },
  important: { title: "Important", icon: MessageSquareTextIcon, borderClassName: "border-icon-blue", titleClassName: "text-icon-blue" },
  warning: { title: "Warning", icon: TriangleAlertIcon, borderClassName: "border-warning", titleClassName: "text-warning" },
  caution: { title: "Caution", icon: CircleAlertIcon, borderClassName: "border-destructive", titleClassName: "text-destructive" },
};

function alertPresentation(value: string | undefined): AlertPresentation | undefined {
  return value !== undefined && (MARKDOWN_ALERT_TYPES as readonly string[]).includes(value)
    ? ALERT_PRESENTATIONS[value as MarkdownAlertType]
    : undefined;
}

export function MarkdownBlockquote({ className, node: _node, "data-markdown-alert": alert, children, ...props }: MarkdownBlockquoteProps) {
  const presentation = alertPresentation(alert);
  const [expanded, setExpanded] = useState(false);
  if (!presentation) {
    // Row 2439: a quoted reference shows as a compact three-line preview that expands on demand.
    return (
      <blockquote
        className={cn(
          "my-4 border-border border-l-2 pl-3 text-foreground-subtle",
          "[&_p]:my-0 [&_p+p]:mt-2",
          !expanded && "max-h-[4.5rem] overflow-hidden",
          className,
        )}
        data-markdown-blockquote=""
        data-quote-preview={expanded ? "expanded" : "compact"}
        onClick={() => setExpanded((value) => !value)}
        {...props}
      >
        {children}
      </blockquote>
    );
  }

  const Icon = presentation.icon;
  return (
    <blockquote
      className={cn("my-4 border-l-2 pl-3", presentation.borderClassName, "[&_p]:my-0 [&_p+p]:mt-2", className)}
      data-markdown-alert={alert}
      {...props}
    >
      <p className={cn("flex items-center gap-1.5 font-medium", presentation.titleClassName)}>
        <Icon className="size-4 shrink-0" />
        {presentation.title}
      </p>
      {children}
    </blockquote>
  );
}
