import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type IGraphMemoryService, type IMemoryService, type ProjectMemoryWorkspaceSummary } from "@orvlet/services";
import { GraphMemoryPanel, type GraphMemoryProject } from "@/settings/GraphMemoryPanel.js";
import { TID_SETTINGS_MEMORY_SWITCH } from "@orvlet/shared";
import { Switch } from "@/components/ui/switch.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  MemorySettingsViewer,
  type MemoryViewerLoadingState,
} from "@/settings/MemorySettingsViewer.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { MemoryAutoRecallSettingsRow } from "@/settings/MemoryAutoRecallSettingsRow.js";
import { VerifiedRepairMemorySettingsRow } from "@/settings/VerifiedRepairMemorySettingsRow.js";
import { MemoryReorganizePanel, type MemoryReorganizeService } from "@/settings/MemoryReorganizePanel.js";
import { ReviewFeedbackMemoryPanel, type ReviewFeedbackMemoryService } from "@/settings/ReviewFeedbackMemoryPanel.js";

// Review and revisions are optional so a viewer without the management agent still lists files.
type MemoryCatalogService = Pick<IMemoryService, "listProjectMemories"> &
  Partial<Pick<IMemoryService, "readProjectMemoryFile" | "reviewProjectMemory" | "reviseProjectMemory">> &
  Partial<MemoryReorganizeService> &
  Partial<ReviewFeedbackMemoryService>;

function reorganizeServiceOf(service: MemoryCatalogService): MemoryReorganizeService | undefined {
  return service.listReorganizeTasks &&
    service.startMemoryReorganize &&
    service.getMemoryReorganize &&
    service.cancelMemoryReorganize &&
    service.acceptMemoryReorganize &&
    service.discardMemoryReorganize
    ? (service as MemoryReorganizeService)
    : undefined;
}

function normalizeWorkspaceDisplayName(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "project";
}

function buildWorkspaceDisplayNameMap(names: readonly string[]): ReadonlyMap<string, string> {
  const matches = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const candidate of names) {
    const displayName = candidate.trim();
    const slug = normalizeWorkspaceDisplayName(displayName);
    if (!displayName || !slug || ambiguous.has(slug)) continue;
    const existing = matches.get(slug);
    if (existing && existing !== displayName) {
      matches.delete(slug);
      ambiguous.add(slug);
      continue;
    }
    matches.set(slug, displayName);
  }
  return matches;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function MemorySettingsSection({
  memoryEnabled,
  memoryService,
  onMemoryEnabledChange,
  projectMemoryViewerAvailable,
  workspaceDisplayNames = [],
  reorganizeProject,
  graphMemoryService = null,
  graphProject = null,
}: {
  memoryEnabled: boolean;
  memoryService: MemoryCatalogService;
  onMemoryEnabledChange: (enabled: boolean) => Promise<void>;
  projectMemoryViewerAvailable: boolean;
  workspaceDisplayNames?: readonly string[];
  /** The active local project, for Reorganize memory (specs/memory-reorganize.md). */
  reorganizeProject?: { workspacePath: string; workspaceIdentity?: string; label: string } | null;
  /** Local Host graph memory (specs/graph-memory.md, row 2958). */
  graphMemoryService?: IGraphMemoryService | null;
  graphProject?: GraphMemoryProject | null;
}) {
  const reorganizeService = reorganizeServiceOf(memoryService);
  const { intl } = useOrvletIntl();
  const catalogRequestIdRef = useRef(0);
  const [catalogState, setCatalogState] = useState<MemoryViewerLoadingState>("idle");
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [workspaces, setWorkspaces] = useState<ProjectMemoryWorkspaceSummary[]>([]);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null);

  const refreshCatalog = useCallback(async (): Promise<ProjectMemoryWorkspaceSummary[] | null> => {
    const requestId = catalogRequestIdRef.current + 1;
    catalogRequestIdRef.current = requestId;
    setCatalogState("loading");
    setCatalogError(null);
    try {
      const result = await memoryService.listProjectMemories();
      if (catalogRequestIdRef.current !== requestId) {
        return null;
      }
      setWorkspaces(result);
      setCatalogState("ready");
      return result;
    } catch (error) {
      if (catalogRequestIdRef.current !== requestId) {
        return null;
      }
      setWorkspaces([]);
      setSelectedWorkspaceId(null);
      setCatalogError(getErrorMessage(error));
      setCatalogState("error");
      return null;
    }
  }, [memoryService]);

  useEffect(() => {
    if (memoryEnabled && projectMemoryViewerAvailable) {
      void refreshCatalog();
      return;
    }

    catalogRequestIdRef.current += 1;
    setCatalogState("idle");
    setCatalogError(null);
    setWorkspaces([]);
    setSelectedWorkspaceId(null);
  }, [memoryEnabled, projectMemoryViewerAvailable, refreshCatalog]);

  const displayWorkspaces = useMemo(() => {
    const displayNameBySlug = buildWorkspaceDisplayNameMap(workspaceDisplayNames);
    const orderBySlug = new Map<string, number>();
    for (const [index, name] of workspaceDisplayNames.entries()) {
      const slug = normalizeWorkspaceDisplayName(name);
      if (!orderBySlug.has(slug)) orderBySlug.set(slug, index);
    }
    return workspaces
      .map((workspace, catalogIndex) => {
        const slug = normalizeWorkspaceDisplayName(workspace.label);
        return {
          catalogIndex,
          order: orderBySlug.get(slug) ?? Number.POSITIVE_INFINITY,
          workspace: {
            ...workspace,
            label: displayNameBySlug.get(slug) ?? workspace.label,
          },
        };
      })
      .sort((left, right) => left.order - right.order || left.catalogIndex - right.catalogIndex)
      .map(({ workspace }) => workspace);
  }, [workspaceDisplayNames, workspaces]);
  const selectedWorkspace = useMemo(
    () => displayWorkspaces.find((workspace) => workspace.id === selectedWorkspaceId),
    [displayWorkspaces, selectedWorkspaceId],
  );

  useEffect(() => {
    const firstWorkspace = displayWorkspaces[0];
    if (!firstWorkspace) {
      setSelectedWorkspaceId(null);
      return;
    }
    if (
      !selectedWorkspaceId ||
      !displayWorkspaces.some((workspace) => workspace.id === selectedWorkspaceId)
    ) {
      setSelectedWorkspaceId(firstWorkspace.id);
    }
  }, [displayWorkspaces, selectedWorkspaceId]);

  const handleRefresh = useCallback(async () => {
    await (refreshCatalog)();
  }, [refreshCatalog]);

  return (
    <div className="space-y-6">
      <SettingsGroupCard>
        <SettingsRow
          label={intl.formatMessage({
            id: "settings.memory.workspaceMemory",
          })}
          description={intl.formatMessage({
            id: "settings.memoryDescription",
          })}
          control={
            <Switch
              aria-label={intl.formatMessage({
                id: "settings.memory.workspaceMemory",
              })}
              checked={memoryEnabled}
              data-testid={TID_SETTINGS_MEMORY_SWITCH}
              onCheckedChange={(checked) => {
                void onMemoryEnabledChange(checked);
              }}
            />
          }
        />
        {/* Automatic recall rides on memory (specs/memory-auto-recall.md). */}
        {memoryEnabled ? <MemoryAutoRecallSettingsRow /> : null}
        {/* Independent of Workspace Memory: fixes proven by repair loops (specs/verified-repair-memory.md). */}
        <VerifiedRepairMemorySettingsRow
          workspace={
            reorganizeProject
              ? {
                  workspacePath: reorganizeProject.workspacePath,
                  ...(reorganizeProject.workspaceIdentity
                    ? { workspaceIdentity: reorganizeProject.workspaceIdentity }
                    : {}),
                }
              : undefined
          }
        />
      </SettingsGroupCard>

      {!projectMemoryViewerAvailable ? (
        <div className="rounded-xl border border-dashed border-border bg-transparent px-4 py-8 text-center text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "settings.memory.viewer.localOnly" })}
        </div>
      ) : !memoryEnabled ? null : (
        <MemorySettingsViewer
          catalogError={catalogError}
          catalogState={catalogState}
          previewService={memoryService.readProjectMemoryFile ? memoryService as Pick<IMemoryService, "readProjectMemoryFile"> : undefined}
          reviewService={
            memoryService.reviewProjectMemory && memoryService.reviseProjectMemory
              ? (memoryService as Pick<IMemoryService, "reviewProjectMemory" | "reviseProjectMemory">)
              : undefined
          }
          selectedWorkspace={selectedWorkspace}
          workspaces={displayWorkspaces}
          onRefresh={handleRefresh}
          onScopeKeyChange={(workspaceId) =>
            (() => setSelectedWorkspaceId(workspaceId))()
          }
        />
      )}
      {projectMemoryViewerAvailable && memoryEnabled && reorganizeService && reorganizeProject ? (
        <MemoryReorganizePanel
          service={reorganizeService}
          target={{
            workspacePath: reorganizeProject.workspacePath,
            ...(reorganizeProject.workspaceIdentity ? { workspaceIdentity: reorganizeProject.workspaceIdentity } : {}),
          }}
          projectLabel={reorganizeProject.label}
        />
      ) : null}
      {projectMemoryViewerAvailable && memoryEnabled && reorganizeProject && memoryService.previewReviewFeedback && memoryService.saveReviewFeedback ? (
        <ReviewFeedbackMemoryPanel
          service={memoryService as ReviewFeedbackMemoryService}
          target={{
            workspacePath: reorganizeProject.workspacePath,
            ...(reorganizeProject.workspaceIdentity ? { workspaceIdentity: reorganizeProject.workspaceIdentity } : {}),
          }}
          onSaved={() => void refreshCatalog()}
        />
      ) : null}
      {/* Typed project graph with provenance on every fact, and its benchmarks (specs/graph-memory.md). */}
      <GraphMemoryPanel service={graphMemoryService} project={graphProject} />
    </div>
  );
}
