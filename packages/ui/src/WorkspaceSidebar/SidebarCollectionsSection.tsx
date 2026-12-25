import { useCallback, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Ellipsis, Plus, Sparkles } from "lucide-react";
import type { OrvletProjectMirrorCollectionsPreview } from "@orvlet/services";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { Button } from "@/components/ui/button.js";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { bumpTaskListMembershipVersion } from "@/v4/taskListMembershipVersion.js";
import { TaskOrganizationDialog } from "@/sidebar-tasks/TaskOrganizationDialog.js";

/**
 * Collapsible "Collections" section of the Collections view. Its menu offers New collection and, only when
 * such data exists, the one-time user-confirmed removal of collections that merely mirror a project.
 */
export function SidebarCollectionsSection({
  open,
  onOpenChange,
  onCreateCollection,
  createDisabledReason,
  workspaceScopes,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreateCollection: (() => void) | null;
  createDisabledReason?: string;
  workspaceScopes: Array<{ workspacePath: string; workspaceIdentity?: string }>;
  children: ReactNode;
}) {
  const { intl } = useOrvletIntl();
  const services = useBaseWorkspaceServices();
  const requestConfirmation = useConfirmDialog();
  const [mirrorPreview, setMirrorPreview] = useState<OrvletProjectMirrorCollectionsPreview | null>(
    null,
  );
  const [organizeOpen, setOrganizeOpen] = useState(false);
  const title = intl.formatMessage({ id: "workspaceSidebar.collectionsSection" });
  const newCollectionLabel = intl.formatMessage({ id: "taskGroup.newGroup" });
  const canCreate = Boolean(onCreateCollection) && !createDisabledReason;

  const handleMenuOpenChange = useCallback(
    (menuOpen: boolean) => {
      if (!menuOpen) {
        return;
      }
      void services.orvletTaskService
        .previewProjectMirrorCollections()
        .then(setMirrorPreview)
        .catch((error: unknown) => {
          setMirrorPreview(null);
          logger.warn("[SidebarCollectionsSection] could not count mirror collections", error);
        });
    },
    [services.orvletTaskService],
  );

  const handleRemoveMirrors = useCallback(async () => {
    const preview = await services.orvletTaskService.previewProjectMirrorCollections();
    if (preview.collectionCount === 0) {
      setMirrorPreview(preview);
      return;
    }
    const confirmed = await requestConfirmation({
      title: intl.formatMessage({ id: "taskGroup.removeMirrors.title" }),
      description: intl.formatMessage(
        { id: "taskGroup.removeMirrors.description" },
        { collections: String(preview.collectionCount), tasks: String(preview.taskCount) },
      ),
      confirmLabel: intl.formatMessage({ id: "taskGroup.removeMirrors.confirm" }),
      confirmVariant: "destructive",
    });
    if (!confirmed) {
      return;
    }
    try {
      const result = await services.orvletTaskService.removeProjectMirrorCollections({
        workspaceScopes,
      });
      setMirrorPreview(null);
      bumpTaskListMembershipVersion();
      toast(
        intl.formatMessage(
          { id: "taskGroup.removeMirrors.done" },
          { count: String(result.collectionCount) },
        ),
      );
    } catch (error) {
      logger.error("[SidebarCollectionsSection] mirror collection removal failed", error);
      toast(intl.formatMessage({ id: "taskGroup.removeMirrors.failed" }));
    }
  }, [intl, requestConfirmation, services.orvletTaskService, workspaceScopes]);

  return (
    <section
      data-testid="sidebar-collections-section"
      aria-label={title}
      className="group/purpose-section relative"
    >
      <Collapsible open={open} onOpenChange={onOpenChange}>
        <div className="flex h-7 min-w-0 items-center">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex h-7 min-w-0 flex-1 items-center gap-1 rounded-md px-2.5 text-left text-ui-base font-medium text-foreground-subtlest transition-colors hover:text-foreground focus-visible:text-foreground"
            >
              <span className="min-w-0 truncate">{title}</span>
              {open ? (
                <ChevronDown aria-hidden="true" className="size-3.5 shrink-0" />
              ) : (
                <ChevronRight aria-hidden="true" className="size-3.5 shrink-0" />
              )}
            </button>
          </CollapsibleTrigger>
          <div className="flex shrink-0 items-center gap-0.5 pr-1.5">
            <ControlHintTooltip title={createDisabledReason ?? newCollectionLabel}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="text-foreground-subtle hover:text-foreground"
                aria-label={newCollectionLabel}
                data-testid="sidebar-new-collection"
                disabled={!canCreate}
                onClick={() => {
                  if (canCreate) {
                    onOpenChange(true);
                    onCreateCollection?.();
                  }
                }}
              >
                <Plus className="size-3.5" />
              </Button>
            </ControlHintTooltip>
            <DropdownMenu onOpenChange={handleMenuOpenChange}>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="text-foreground-subtle hover:text-foreground data-[state=open]:text-foreground"
                  aria-label={intl.formatMessage({
                    id: "workspaceSidebar.collectionsSectionActions",
                  })}
                  data-testid="sidebar-collections-actions"
                >
                  <Ellipsis className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-56">
                <DropdownMenuItem
                  disabled={!canCreate}
                  onSelect={() => {
                    onOpenChange(true);
                    onCreateCollection?.();
                  }}
                >
                  <Plus className="size-4" />
                  {newCollectionLabel}
                </DropdownMenuItem>
                <DropdownMenuItem data-testid="sidebar-organize-tasks" onSelect={() => setOrganizeOpen(true)}>
                  <Sparkles className="size-4" />
                  Organize tasks…
                </DropdownMenuItem>
                {mirrorPreview && mirrorPreview.collectionCount > 0 ? (
                  <DropdownMenuItem
                    data-testid="sidebar-remove-mirror-collections"
                    onSelect={() => {
                      void handleRemoveMirrors();
                    }}
                  >
                    {intl.formatMessage({ id: "taskGroup.removeMirrors" })}
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        {/* Kept mounted while collapsed so New collection stays available from the header. */}
        <CollapsibleContent forceMount className="data-[state=closed]:hidden">
          {children}
        </CollapsibleContent>
      </Collapsible>
      <TaskOrganizationDialog open={organizeOpen} onOpenChange={setOrganizeOpen} workspaceScopes={workspaceScopes} />
    </section>
  );
}
