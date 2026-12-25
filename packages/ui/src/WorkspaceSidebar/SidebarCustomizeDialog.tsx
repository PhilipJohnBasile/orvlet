import { ArrowDown, ArrowUp, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Switch } from "@/components/ui/switch.js";
import { useSidebarCustomization } from "@/hooks/useSidebarCustomization.js";
import {
  SIDEBAR_SHORTCUT_IDS,
  moveSidebarSection,
  moveSidebarShortcut,
  setSidebarSectionHidden,
  setSidebarShortcutPinned,
  type SidebarSectionId,
  type SidebarShortcutId,
} from "@/lib/sidebarCustomization.js";

const SECTION_LABELS: Record<SidebarSectionId, string> = {
  pinned: "Pinned tasks",
  projects: "Projects",
  conversations: "No project",
};

const SHORTCUT_LABELS: Record<SidebarShortcutId, string> = {
  agentManager: "Agents",
  automations: "Automations",
  plugins: "Plugins",
};

/**
 * View menu → Customize sidebar… (specs/sidebar-organization.md): reorder, hide or show the sidebar
 * sections and pin the shortcut buttons next to the command palette. Changes apply at once and are
 * kept for this profile; Reset restores the defaults.
 */
export function SidebarCustomizeDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { customization, update, reset } = useSidebarCustomization();
  const shortcutOrder: SidebarShortcutId[] = [
    ...customization.pinnedShortcuts,
    ...SIDEBAR_SHORTCUT_IDS.filter((id) => !customization.pinnedShortcuts.includes(id)),
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="sidebar-customize-dialog">
        <DialogHeader>
          <DialogTitle>Customize sidebar</DialogTitle>
          <DialogDescription>
            Choose the order of the sidebar sections, hide the ones you do not use and pin shortcuts. Every
            window of this profile uses the same layout.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <section className="space-y-2" aria-label="Sections">
            <h3 className="text-ui-sm font-medium text-foreground-subtle">Sections</h3>
            <ol className="space-y-1">
              {customization.sectionOrder.map((id, index) => {
                const hidden = customization.hiddenSections.includes(id);
                return (
                  <li
                    key={id}
                    className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-hover"
                    data-testid={`sidebar-customize-section-${id}`}
                  >
                    <span className="min-w-0 flex-1 truncate text-ui-base text-foreground">{SECTION_LABELS[id]}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Move ${SECTION_LABELS[id]} up`}
                      disabled={index === 0}
                      data-testid={`sidebar-customize-section-${id}-up`}
                      onClick={() => update((value) => moveSidebarSection(value, id, -1))}
                    >
                      <ArrowUp className="size-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Move ${SECTION_LABELS[id]} down`}
                      disabled={index === customization.sectionOrder.length - 1}
                      data-testid={`sidebar-customize-section-${id}-down`}
                      onClick={() => update((value) => moveSidebarSection(value, id, 1))}
                    >
                      <ArrowDown className="size-3.5" aria-hidden="true" />
                    </Button>
                    <Switch
                      aria-label={`Show ${SECTION_LABELS[id]}`}
                      checked={!hidden}
                      data-testid={`sidebar-customize-section-${id}-visible`}
                      onCheckedChange={(checked) => update((value) => setSidebarSectionHidden(value, id, !checked))}
                    />
                  </li>
                );
              })}
            </ol>
          </section>
          <section className="space-y-2" aria-label="Pinned shortcuts">
            <h3 className="text-ui-sm font-medium text-foreground-subtle">Pinned shortcuts</h3>
            <ol className="space-y-1">
              {shortcutOrder.map((id) => {
                const pinned = customization.pinnedShortcuts.includes(id);
                const pinnedIndex = customization.pinnedShortcuts.indexOf(id);
                return (
                  <li
                    key={id}
                    className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-hover"
                    data-testid={`sidebar-customize-shortcut-${id}`}
                  >
                    <span className="min-w-0 flex-1 truncate text-ui-base text-foreground">{SHORTCUT_LABELS[id]}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Move ${SHORTCUT_LABELS[id]} left`}
                      disabled={!pinned || pinnedIndex === 0}
                      onClick={() => update((value) => moveSidebarShortcut(value, id, -1))}
                    >
                      <ArrowUp className="size-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Move ${SHORTCUT_LABELS[id]} right`}
                      disabled={!pinned || pinnedIndex === customization.pinnedShortcuts.length - 1}
                      onClick={() => update((value) => moveSidebarShortcut(value, id, 1))}
                    >
                      <ArrowDown className="size-3.5" aria-hidden="true" />
                    </Button>
                    <Switch
                      aria-label={`Pin ${SHORTCUT_LABELS[id]}`}
                      checked={pinned}
                      data-testid={`sidebar-customize-shortcut-${id}-pinned`}
                      onCheckedChange={(checked) => update((value) => setSidebarShortcutPinned(value, id, checked))}
                    />
                  </li>
                );
              })}
            </ol>
            <p className="text-ui-sm text-foreground-subtle">
              Unpinning a shortcut only removes its button; the feature stays available.
            </p>
          </section>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" data-testid="sidebar-customize-reset" onClick={reset}>
            <RotateCcw className="size-3.5" aria-hidden="true" />
            Reset to default
          </Button>
          <Button type="button" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
