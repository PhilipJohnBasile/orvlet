import { useCallback, useEffect, useRef, useState } from "react";
import { SettingsNoProjectNotice } from "@/settings/SettingsNoProjectNotice.js";
import { FolderOpen, RotateCcw, Save, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { logger } from "@/logger.js";
import { resolveWorkspaceFileSearchTarget } from "@/settings/workspaceFileSearchTarget.js";
import type { WorkspacePurpose } from "@orvlet/shared";

interface WorkspaceFileSearchSectionProps {
  workspacePath?: string | null;
  workspaceIdentity?: string;
  workspacePurpose?: WorkspacePurpose;
  workspaceLabel?: string;
}

type IgnoreFileState = {
  content: string;
  source: "file" | "template";
};

/**
 * Workspace Search Ignored Rules (.orvletignore) edit page.
 * The rule file is the single source of truth for directory exclusions: saving an edit takes effect immediately (the next scan reads the new content);
 * "Sync from .gitignore" and "Restore default rules" are partial operations: they rewrite only their respective marked sections
 * (the gitignore-synchronized section / the default exclusion section), leaving the user's custom rule area unaffected; the result is filled into the editing box,
 * and must be saved for it to take effect.
 */
export function WorkspaceFileSearchSection({
  workspacePath,
  workspaceIdentity,
  workspacePurpose,
  workspaceLabel,
}: WorkspaceFileSearchSectionProps) {
  const target = resolveWorkspaceFileSearchTarget({
    workspacePath,
    workspaceIdentity,
    workspacePurpose,
    workspaceLabel,
  });
  // Without a project (none open, or only the "No project" conversation workspace) the editor is
  // unavailable; the workspace service hook chain is not attached at all.
  if (target.kind === "none") {
    return <NoWorkspaceFileSearchHint />;
  }
  return (
    <ActiveWorkspaceFileSearchEditor
      workspacePath={target.path}
      workspaceIdentity={workspaceIdentity}
      workspaceName={target.name}
    />
  );
}

function NoWorkspaceFileSearchHint() {
  const { intl } = useOrvletIntl();
  return (
    <div className="space-y-3">
      <div className="text-ui-base font-medium text-foreground-subtle">
        {intl.formatMessage({ id: "settings.workspaceFileSearch.description" })}
      </div>
      <SettingsNoProjectNotice testId="workspace-file-search-no-project">
        {intl.formatMessage({ id: "settings.workspaceFileSearch.noWorkspace" })}
      </SettingsNoProjectNotice>
    </div>
  );
}

function ActiveWorkspaceFileSearchEditor({
  workspacePath,
  workspaceIdentity,
  workspaceName,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceName: string;
}) {
  const { intl } = useOrvletIntl();
  const platform = usePlatform();
  const resolution = useWorkspaceServicesResolution(workspacePath, undefined, workspaceIdentity);
  const services = resolution.services;
  const rpcReady = resolution.rpcReady;

  const [loaded, setLoaded] = useState<IgnoreFileState | null>(null);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const loadVersionRef = useRef(0);

  const load = useCallback(async () => {
    if (!workspacePath || !rpcReady) {
      return;
    }
    const version = loadVersionRef.current + 1;
    loadVersionRef.current = version;
    setLoading(true);
    try {
      const result = await services.fileService.readWorkspaceFileSearchIgnore({
        rootPath: workspacePath,
      });
      if (loadVersionRef.current !== version) {
        return;
      }
      setLoaded({ content: result.content, source: result.source });
      setDraft(result.content);
    } catch (error) {
      if (loadVersionRef.current !== version) {
        return;
      }
      logger.warn("[WorkspaceFileSearchSection] to read .orvletignore failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      toast(intl.formatMessage({ id: "settings.workspaceFileSearch.loadFailed" }));
    } finally {
      if (loadVersionRef.current === version) {
        setLoading(false);
      }
    }
  }, [intl, rpcReady, services, workspacePath]);

  // Partial operation: rewrite only the corresponding marked area ("sync-gitignore" rewrites the gitignore-synchronized area; "reset-defaults"
  // restores the default exclusion section); the user's customized rule area is not affected; the result fills the editing box and must be saved to take effect.
  const applyTransform = useCallback(
    async (transform: "sync-gitignore" | "reset-defaults") => {
      if (!workspacePath || !rpcReady) {
        return;
      }
      const version = loadVersionRef.current + 1;
      loadVersionRef.current = version;
      try {
        const result = await services.fileService.applyWorkspaceFileSearchIgnoreTransform({
          rootPath: workspacePath,
          transform,
        });
        if (loadVersionRef.current !== version) {
          return;
        }
        // Update the editing box contents; after loading, the dirty flag naturally follows from whether the content differs.
        setDraft(result.content);
      } catch (error) {
        if (loadVersionRef.current !== version) {
          return;
        }
        logger.warn(
          "[WorkspaceFileSearchSection] Applications .orvletignore Division operation failed",
          {
            transform,
            error: error instanceof Error ? error.message : String(error),
          },
        );
        toast(intl.formatMessage({ id: "settings.workspaceFileSearch.transformFailed" }));
      }
    },
    [intl, rpcReady, services, workspacePath],
  );

  useEffect(() => {
    if (!workspacePath || !rpcReady) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoaded(null);
    setDraft("");
    void load();
    // Loading depends on the workspace/services inversion; reload when the workspace is replaced.
  }, [load, rpcReady, workspacePath]);

  const handleSave = useCallback(async () => {
    if (!workspacePath) {
      return;
    }
    setSaving(true);
    try {
      await services.fileService.writeWorkspaceFileSearchIgnore({
        rootPath: workspacePath,
        content: draft,
      });
      setLoaded({ content: draft, source: "file" });
      toast(intl.formatMessage({ id: "settings.workspaceFileSearch.saved" }));
    } catch (error) {
      logger.warn("[WorkspaceFileSearchSection] save .orvletignore failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      toast(intl.formatMessage({ id: "settings.workspaceFileSearch.saveFailed" }));
    } finally {
      setSaving(false);
    }
  }, [draft, intl, services, workspacePath]);

  // Conservatively treat this as "create the editing box": the template (.orvletignore not yet created) is allowed to be saved even if not edited,
  // Otherwise, the user could never create the file on the page the first time without changing anything; the "Save changes" button would simply be disabled.
  const canSave = loaded === null || loaded.source === "template" || draft !== loaded.content;
  // "There are unsaved changes" is based on the actual difference (it does not appear when the template is not edited).
  const dirty = loaded !== null && loaded.source === "file" && draft !== loaded.content;

  // "Open file location": .orvletignore is located at the workspace root; open the root directory where it resides
  // (and the consistency catalogue for WindowsCaptionMenuButton/ModelTrajectoryPane above).
  // For a remote workspace, the rule file is on the remote machine; the local file manager cannot open it, so the button is hidden.
  const isLocalWorkspace = !workspaceIdentity?.trim();
  const revealTargetReady = loaded?.source === "file";
  const handleReveal = useCallback(async () => {
    const result = await platform.openInFileManager(workspacePath);
    if (!result.success) {
      toast(intl.formatMessage({ id: "appHeader.openInFileManagerFailed" }));
    }
  }, [intl, platform, workspacePath]);

  return (
    // Page setup uses a unified standard: a guide plus a SettingsGroupCard card,
    // Text is unified to text-ui-base; the textarea retains it because the content is rule text that must be preserved.
    <div className="space-y-3">
      <div className="text-ui-base font-medium text-foreground-subtle">
        {intl.formatMessage({ id: "settings.workspaceFileSearch.description" })}
      </div>
      <SettingsGroupCard>
        <div className="space-y-3 px-4 py-3">
          <div className="min-w-0" data-testid="workspace-file-search-target">
            <div className="truncate text-ui-base font-medium text-foreground">
              {intl.formatMessage(
                { id: "settings.workspaceFileSearch.editingFor" },
                { workspace: workspaceName },
              )}
            </div>
            <div
              className="truncate font-mono text-ui-sm text-foreground-subtle"
              title={workspacePath}
            >
              {workspacePath}
            </div>
          </div>
          {loaded?.source === "template" ? (
            <div className="text-ui-base leading-6 text-foreground-subtle">
              {intl.formatMessage({ id: "settings.workspaceFileSearch.templateHint" })}
            </div>
          ) : null}
          <Textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              // Ctrl/Cmd+S shortcut: triggers save from within the editor, preventing browser default.
              if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
                event.preventDefault();
                if (canSave && !saving && !loading) {
                  void handleSave();
                }
              }
            }}
            spellCheck={false}
            disabled={loading || saving}
            className="min-h-64 w-full font-mono text-ui-base"
            aria-label={intl.formatMessage({ id: "settings.workspaceFileSearch.editorLabel" })}
            data-testid="workspace-file-search-ignore-editor"
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="default"
              size="sm"
              disabled={!canSave || saving || loading}
              onClick={() => void handleSave()}
              data-testid="workspace-file-search-ignore-save"
            >
              <Save className="size-4" />
              {intl.formatMessage({ id: "settings.workspaceFileSearch.save" })}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={loading || saving}
              onClick={() => void applyTransform("sync-gitignore")}
              data-testid="workspace-file-search-ignore-resync"
            >
              <RotateCcw className="size-4" />
              {intl.formatMessage({ id: "settings.workspaceFileSearch.resync" })}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={loading || saving}
              onClick={() => void applyTransform("reset-defaults")}
              data-testid="workspace-file-search-ignore-restore-defaults"
            >
              <Undo2 className="size-4" />
              {intl.formatMessage({ id: "settings.workspaceFileSearch.restoreDefaults" })}
            </Button>
            {isLocalWorkspace ? (
              <Button
                variant="outline"
                size="sm"
                disabled={!revealTargetReady || loading || saving}
                title={
                  revealTargetReady
                    ? undefined
                    : intl.formatMessage({ id: "settings.workspaceFileSearch.revealHint" })
                }
                onClick={() => void handleReveal()}
                data-testid="workspace-file-search-ignore-reveal"
              >
                <FolderOpen className="size-4" />
                {intl.formatMessage({ id: "settings.workspaceFileSearch.reveal" })}
              </Button>
            ) : null}
            {dirty ? (
              <span className="text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "settings.workspaceFileSearch.unsaved" })}
              </span>
            ) : null}
          </div>
        </div>
      </SettingsGroupCard>
    </div>
  );
}
