// Collapsible section of the Session info pane (specs/session-info-panel.md "Layout"). The header
// is a real button with aria-expanded/aria-controls; the chevron honours reduced motion.
import { useId, type ReactNode } from "react";
import { ChevronRightIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu.js";

export interface SessionInfoSectionProps {
  id: string;
  title: string;
  expanded: boolean;
  onToggle: (id: string) => void;
  /** Short text after the title, visible while collapsed (e.g. "42% used"). */
  summary?: ReactNode;
  /** Controls next to the header that are not part of the toggle (e.g. a settings gear). */
  actions?: ReactNode;
  /** Row 3196: the user hid this row; it renders nothing. */
  hidden?: boolean;
  /** Row 3196: the header's context menu offers "Hide this row". */
  onHide?: (id: string) => void;
  children: ReactNode;
}

export function SessionInfoSection({ id, title, expanded, onToggle, summary, actions, hidden = false, onHide, children }: SessionInfoSectionProps) {
  const contentId = useId();
  if (hidden) return null;
  const section = (
    <section
      aria-label={title}
      data-session-info-section={id}
      data-expanded={expanded ? "true" : "false"}
      className="flex flex-col border-b border-border last:border-b-0"
    >
      <div className="flex min-w-0 items-center gap-1 px-2 pt-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={contentId}
          data-session-info-toggle={id}
          onClick={() => onToggle(id)}
          className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 text-left hover:bg-hover"
        >
          <ChevronRightIcon
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0 text-foreground-subtlest transition-transform duration-150 motion-reduce:transition-none",
              expanded && "rotate-90",
            )}
          />
          <span className="min-w-0 flex-1 truncate text-ui-sm font-medium text-foreground-subtle">{title}</span>
          {!expanded && summary !== undefined && summary !== null ? (
            <span className="shrink-0 text-ui-sm tabular-nums text-foreground-subtlest">{summary}</span>
          ) : null}
        </button>
        {actions ? <div className="flex shrink-0 items-center gap-0.5">{actions}</div> : null}
      </div>
      <div id={contentId} hidden={!expanded} className="px-3.5 pb-3 pt-1">
        {expanded ? children : null}
      </div>
    </section>
  );
  if (!onHide) return section;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{section}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem data-testid={`session-info-hide-${id}`} onSelect={() => onHide(id)}>
          Hide this row
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** Label/value row used across sections. */
export function SessionInfoRow({ label, children, title }: { label: string; children: ReactNode; title?: string }) {
  return (
    <div className="flex min-h-7 min-w-0 items-center gap-3 text-ui-sm" title={title}>
      <span className="w-24 shrink-0 text-foreground-subtle">{label}</span>
      <div className="flex min-w-0 flex-1 items-center justify-end gap-2 text-right text-foreground">{children}</div>
    </div>
  );
}
