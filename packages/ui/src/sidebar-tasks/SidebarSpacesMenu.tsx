// Space switcher for the sidebar toolbar (specs/sidebar-organization.md, "Spaces").
import { useMemo, useState } from "react";
import { ChevronDown, ChevronUp, Layers } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Input } from "@/components/ui/input.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { findActiveSpace, useSidebarSpacesStore } from "@/sidebar-tasks/spaces.js";
import { projectIdentityOf } from "@/sidebar-tasks/taskArrangement.js";
import { useTaskCollectionStore } from "@/store/taskCollectionStore.js";

interface SpaceProjectChoice {
  workspacePath: string;
  workspaceIdentity?: string | undefined;
  label: string;
}

export function SidebarSpacesMenu({ projectTabs }: { projectTabs: readonly SpaceProjectChoice[] }) {
  const { intl } = useOrvletIntl();
  const spaces = useSidebarSpacesStore((state) => state.spaces);
  const activeSpaceId = useSidebarSpacesStore((state) => state.activeSpaceId);
  const setActiveSpace = useSidebarSpacesStore((state) => state.setActiveSpace);
  const createSpace = useSidebarSpacesStore((state) => state.createSpace);
  const renameSpace = useSidebarSpacesStore((state) => state.renameSpace);
  const deleteSpace = useSidebarSpacesStore((state) => state.deleteSpace);
  const toggleProject = useSidebarSpacesStore((state) => state.toggleProject);
  const toggleCollection = useSidebarSpacesStore((state) => state.toggleCollection);
  const moveProject = useSidebarSpacesStore((state) => state.moveProject);
  const movePinnedTask = useSidebarSpacesStore((state) => state.movePinnedTask);
  const collections = useTaskCollectionStore((state) => state.collections);
  const activeSpace = useMemo(() => findActiveSpace({ spaces, activeSpaceId }), [spaces, activeSpaceId]);
  const [draftName, setDraftName] = useState("");
  const [renaming, setRenaming] = useState(false);
  const label = activeSpace?.name ?? intl.formatMessage({ id: "spaces.all" });

  const submitName = () => {
    if (renaming && activeSpace) renameSpace(activeSpace.id, draftName);
    else createSpace(draftName);
    setDraftName("");
    setRenaming(false);
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="sidebar-space-menu"
          className="min-w-0 gap-1 text-ui-sm font-medium text-foreground-subtle hover:text-foreground data-[state=open]:text-foreground"
          aria-label={intl.formatMessage({ id: "spaces.trigger" }, { name: label })}
        >
          <Layers aria-hidden="true" className="size-3.5" />
          <span className="truncate" data-testid="sidebar-space-label">
            {label}
          </span>
          <ChevronDown aria-hidden="true" className="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={6} className="w-72 p-1.5">
        <DropdownMenuLabel className="pt-1">{intl.formatMessage({ id: "spaces.menuLabel" })}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={activeSpaceId ?? "__all__"}
          onValueChange={(value) => setActiveSpace(value === "__all__" ? null : value)}
        >
          <DropdownMenuRadioItem
            value="__all__"
            data-testid="sidebar-space-all"
            className="data-[state=checked]:bg-selected/60"
          >
            <Layers aria-hidden="true" className="size-4" />
            <span className="font-medium">{intl.formatMessage({ id: "spaces.all" })}</span>
          </DropdownMenuRadioItem>
          {spaces.map((space) => (
            <DropdownMenuRadioItem
              key={space.id}
              value={space.id}
              data-testid={`sidebar-space-${space.name}`}
              className="data-[state=checked]:bg-selected/60"
            >
              <Layers aria-hidden="true" className="size-4" />
              <span className="truncate font-medium">{space.name}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <div
          className="flex items-center gap-1.5 px-1.5 py-1"
          onKeyDown={(event) => {
            // Typing must not trigger the menu's type-ahead, but Escape still closes the menu.
            if (event.key !== "Escape") event.stopPropagation();
          }}
        >
          <Input
            value={draftName}
            data-testid="sidebar-space-name-input"
            className="h-8 text-ui-sm"
            placeholder={intl.formatMessage({ id: "spaces.newPlaceholder" })}
            onChange={(event) => setDraftName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && draftName.trim()) {
                event.preventDefault();
                submitName();
              }
            }}
          />
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-8 shrink-0 px-2.5"
            data-testid="sidebar-space-create"
            disabled={!draftName.trim()}
            onClick={submitName}
          >
            {renaming ? intl.formatMessage({ id: "spaces.rename" }) : intl.formatMessage({ id: "spaces.create" })}
          </Button>
        </div>
        {activeSpace ? (
          <>
            <DropdownMenuItem
              data-testid="sidebar-space-rename"
              onSelect={(event) => {
                event.preventDefault();
                setRenaming(true);
                setDraftName(activeSpace.name);
              }}
            >
              {intl.formatMessage({ id: "spaces.rename" })}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{intl.formatMessage({ id: "spaces.projects" })}</DropdownMenuLabel>
            {projectTabs.map((tab) => {
              const identity = projectIdentityOf(tab);
              return (
                <DropdownMenuCheckboxItem
                  key={identity}
                  checked={activeSpace.projects.includes(identity)}
                  data-testid={`sidebar-space-project-${identity}`}
                  title={tab.workspacePath}
                  onSelect={(event) => event.preventDefault()}
                  onCheckedChange={() => toggleProject(activeSpace.id, identity)}
                >
                  <span className="min-w-0 flex-1 truncate">{tab.label}</span>
                </DropdownMenuCheckboxItem>
              );
            })}
            {activeSpace.projects.length > 1 ? (
              <>
                <DropdownMenuLabel>{intl.formatMessage({ id: "spaces.projectOrder" })}</DropdownMenuLabel>
                {activeSpace.projects.map((identity, index) => {
                  const tab = projectTabs.find((candidate) => projectIdentityOf(candidate) === identity);
                  return (
                    <div key={identity} className="flex min-w-0 items-center gap-1 px-2 py-0.5" data-testid={`sidebar-space-project-order-${index}`}>
                      <span className="min-w-0 flex-1 truncate text-ui-sm">{tab?.label ?? identity}</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="size-6 p-0"
                        aria-label={intl.formatMessage({ id: "spaces.moveUp" })}
                        disabled={index === 0}
                        data-testid={`sidebar-space-project-up-${index}`}
                        onClick={() => moveProject(activeSpace.id, identity, -1)}
                      >
                        <ChevronUp aria-hidden="true" className="size-3.5" />
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="size-6 p-0"
                        aria-label={intl.formatMessage({ id: "spaces.moveDown" })}
                        disabled={index === activeSpace.projects.length - 1}
                        data-testid={`sidebar-space-project-down-${index}`}
                        onClick={() => moveProject(activeSpace.id, identity, 1)}
                      >
                        <ChevronDown aria-hidden="true" className="size-3.5" />
                      </Button>
                    </div>
                  );
                })}
              </>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{intl.formatMessage({ id: "spaces.collections" })}</DropdownMenuLabel>
            {collections.length === 0 ? (
              <div className="px-2 py-1 text-ui-xs text-foreground-subtle">
                {intl.formatMessage({ id: "spaces.noCollections" })}
              </div>
            ) : (
              collections.map((collection) => (
                <DropdownMenuCheckboxItem
                  key={collection.id}
                  checked={activeSpace.collections.includes(collection.id)}
                  data-testid={`sidebar-space-collection-${collection.id}`}
                  onSelect={(event) => event.preventDefault()}
                  onCheckedChange={() => toggleCollection(activeSpace.id, collection.id)}
                >
                  <span className="min-w-0 flex-1 truncate">{collection.title}</span>
                </DropdownMenuCheckboxItem>
              ))
            )}
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{intl.formatMessage({ id: "spaces.pinnedTasks" })}</DropdownMenuLabel>
            {(activeSpace.pinnedTasks?.length ?? 0) === 0 ? (
              <div className="px-2 py-1 text-ui-xs text-foreground-subtle">
                {intl.formatMessage({ id: "spaces.noPinnedTasks" })}
              </div>
            ) : (
              activeSpace.pinnedTasks!.map((key, index) => (
                <div key={key} className="flex min-w-0 items-center gap-1 px-2 py-0.5" data-testid={`sidebar-space-pin-order-${index}`}>
                  <span className="min-w-0 flex-1 truncate text-ui-sm" title={key}>
                    {activeSpace.pinnedTaskTitles?.[key] ?? key}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="size-6 p-0"
                    aria-label={intl.formatMessage({ id: "spaces.moveUp" })}
                    disabled={index === 0}
                    data-testid={`sidebar-space-pin-up-${index}`}
                    onClick={() => movePinnedTask(activeSpace.id, key, -1)}
                  >
                    <ChevronUp aria-hidden="true" className="size-3.5" />
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="size-6 p-0"
                    aria-label={intl.formatMessage({ id: "spaces.moveDown" })}
                    disabled={index === (activeSpace.pinnedTasks?.length ?? 0) - 1}
                    data-testid={`sidebar-space-pin-down-${index}`}
                    onClick={() => movePinnedTask(activeSpace.id, key, 1)}
                  >
                    <ChevronDown aria-hidden="true" className="size-3.5" />
                  </Button>
                </div>
              ))
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem data-testid="sidebar-space-delete" onSelect={() => deleteSpace(activeSpace.id)}>
              {intl.formatMessage({ id: "spaces.delete" })}
            </DropdownMenuItem>
            <div className="px-2 pb-1 text-ui-xs text-foreground-subtle">
              {intl.formatMessage({ id: "spaces.deleteNote" })}
            </div>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
