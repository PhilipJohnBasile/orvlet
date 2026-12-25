import type { OrvletPluginComponentKind } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { Badge } from "@/components/ui/badge.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/** The component name (monospace) + optional description (the subline) */
export interface PluginComponentDisplayItem {
  name: string;
  description?: string;
}

/** A group of similar components: type + permission count + list of displayable names/descriptions. */
export interface PluginComponentDisplayGroup {
  kind: OrvletPluginComponentKind;
  /** Permission count: prefer the declared count; if absent, fall back to items.length. */
  count: number;
  items: PluginComponentDisplayItem[];
}

/** Component group logo color: reuse the theme's existing Tailwind color palette so both light and dark themes look right. */
const COMPONENT_BADGE_STYLES: Record<OrvletPluginComponentKind, string> = {
  agent: "bg-violet-500/15 text-violet-500 dark:text-violet-300",
  command: "bg-sky-500/15 text-sky-600 dark:text-sky-300",
  skill: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300",
  hook: "bg-amber-500/15 text-amber-600 dark:text-amber-300",
  mcp: "bg-slate-500/15 text-slate-600 dark:text-slate-300",
  lsp: "bg-rose-500/15 text-rose-600 dark:text-rose-300",
  function: "bg-teal-500/15 text-teal-600 dark:text-teal-300",
};

const COMPONENT_LABEL_IDS: Record<OrvletPluginComponentKind, string> = {
  agent: "settings.plugins.detail.component.agent",
  command: "settings.plugins.detail.component.command",
  skill: "settings.plugins.detail.component.skill",
  hook: "settings.plugins.detail.component.hook",
  mcp: "settings.plugins.detail.component.mcp",
  lsp: "settings.plugins.detail.component.lsp",
  function: "settings.plugins.detail.component.function",
};

/**
 * Shared component name + description are rendered as a two-line description for the marketplace detail view, which is shared with the installed details dialog,
 * ensuring the two stay consistent. Each component item: the first line is the monospace name, the second line is a truncated description (only the name appears when there is no description).
 */
export function PluginComponentGroups({
  groups,
  className,
}: {
  groups: PluginComponentDisplayGroup[];
  className?: string;
}) {
  const { intl } = useOrvletIntl();
  return (
    <div className={cn("space-y-3", className)}>
      {groups.map((group) => (
        <div key={group.kind} className="space-y-1.5">
          <div className="flex items-center gap-2">
            <Badge
              className={cn(
                "rounded-md border-transparent px-1.5 font-medium",
                COMPONENT_BADGE_STYLES[group.kind],
              )}
            >
              {intl.formatMessage({ id: COMPONENT_LABEL_IDS[group.kind] })}
            </Badge>
            <span className="text-ui-xs text-foreground-subtle">
              {intl.formatMessage(
                { id: "settings.plugins.detail.items" },
                { count: String(group.count) },
              )}
            </span>
          </div>
          {group.items.length > 0 ? (
            <ul className="space-y-1">
              {group.items.map((item) => (
                <li key={item.name} className="min-w-0 rounded-md bg-surface px-2 py-1.5">
                  <div className="truncate font-mono text-ui-xs text-foreground">{item.name}</div>
                  {item.description ? (
                    <div className="mt-0.5 line-clamp-2 text-ui-xs leading-snug text-foreground-subtle">
                      {item.description}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ))}
    </div>
  );
}
