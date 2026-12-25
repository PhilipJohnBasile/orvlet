// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Surface switcher at the start of the side pane's tab strip: names the active group (Changes, Files, Browser or
// Canvases) with its open-tab count and opens a labeled menu of the four groups with their shortcuts
// (specs/session-activity-bar.md, specs/clean-pro-ui.md "4a council round 2"). One header row replaces the former title
// row plus pills.
import { useEffect, useMemo } from "react";
import { CheckIcon, ChevronDownIcon, LayersIcon } from "lucide-react";
import { activityBarGroupForShortcut, buildActivityBar } from "@/lib/sessionActivityBar.js";
import type { WorkspaceSidePaneTab } from "@/lib/workspaceSidePane.js";
import { Button } from "@/components/ui/button.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu.js";

interface SessionActivityBarProps {
  tabs: readonly Pick<WorkspaceSidePaneTab, "id" | "type" | "openedAt">[];
  activeTabId: string | undefined;
  onActivateTab: (tabId: string) => void;
}

const IS_MAC = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);

export function SessionActivityBar({ tabs, activeTabId, onActivateTab }: SessionActivityBarProps) {
  const items = useMemo(() => buildActivityBar(tabs, activeTabId), [tabs, activeTabId]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const code = event.code.startsWith("Digit") ? event.code.slice(5) : event.key;
      const group = activityBarGroupForShortcut({ key: code, altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey }, IS_MAC);
      const target = items.find((item) => item.id === group)?.targetTabId;
      if (target === undefined) return;
      event.preventDefault();
      onActivateTab(target);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [items, onActivateTab]);
  const active = items.find((item) => item.active);
  const modifier = IS_MAC ? "⌘⌥" : "Ctrl+Alt+";
  return (
    <div role="toolbar" aria-label="Session activity" data-testid="session-activity-bar" className="mr-1 flex h-full shrink-0 items-center border-r border-border/80 pl-1 pr-1 [app-region:no-drag]">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1 px-1.5 text-ui-sm font-medium text-foreground-subtle hover:text-foreground"
            data-testid="session-activity-trigger"
            title={`Switch pane group (${active?.label ?? "Tabs"}, ${tabs.length} open)`}
            aria-label={`Panels: ${active?.label ?? "None"} (${tabs.length} open)`}
          >
            <LayersIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="sr-only @[320px]/side-pane:not-sr-only">{active?.label ?? "Tabs"}</span>
            {tabs.length > 1 ? (
              <span className="rounded-sm bg-surface px-1 font-sans text-ui-xs leading-4 text-foreground-subtle tabular-nums">
                {tabs.length}
              </span>
            ) : null}
            <ChevronDownIcon className="size-3 shrink-0" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-60">
          {items.map((item, index) => (
            <DropdownMenuItem
              key={item.id}
              disabled={item.disabled}
              data-testid={`session-activity-${item.id}`}
              data-active={item.active ? "" : undefined}
              aria-current={item.active ? "true" : undefined}
              onSelect={() => item.targetTabId !== undefined && onActivateTab(item.targetTabId)}
            >
              <span className="flex size-4 shrink-0 items-center justify-center">{item.active ? <CheckIcon className="size-3.5" aria-hidden="true" /> : null}</span>
              <span className="flex-1">{item.label}</span>
              <span className="text-ui-sm text-foreground-subtle">{item.count > 0 ? item.count : "none open"}</span>
              <span className="text-ui-sm text-foreground-subtle">{modifier}{index + 1}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
