import { runNativeMediaFileAction } from "@/lib/mediaFileActions.js";
import { LocalFileActionsMenu } from "@/components/LocalFileActionsMenu.js";
import { ComparisonArtifactSources } from "@/document-comparison/ComparisonArtifactSources.js";
import { useEditableSceneExport } from "@/file-editor/useEditableSceneExport.js";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ExternalLinkIcon,
  Share2Icon,
  FileDownIcon,
  LockIcon,
  SendIcon,
  GitCompareIcon,
  HistoryIcon,
  Maximize2Icon,
  StarIcon,
} from "lucide-react";
import { getArtifactMediaType } from "@orvlet/shared/artifacts";
import { extractArtifactViews, withArtifactViewAnchor } from "@orvlet/shared/artifact-views";
import { ArtifactHtmlSource, ArtifactSourceToggle, ArtifactViewsMenu } from "./ArtifactViewsMenu.js";
import { ImagePreviewDialog } from "@/components/ai-elements/image-preview-dialog.js";
import { MermaidBlock } from "@/components/ai-elements/mermaid-block.js";
import { Button } from "@/components/ui/button.js";
import { DiffViewer } from "@/components/ui/diff-viewer.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { HtmlWidthFrame } from "@/artifacts/HtmlWidthFrame.js";
import { MarkdownPreviewContent } from "@/previewPaneMarkdownContent.js";
import type { ArtifactSidePaneTab, FileArtifactTarget } from "./artifactSidePaneTab.js";
import { buildDerivedPrintDocument, computeArtifactVersionHash } from "./artifactBytes.js";
import { artifactImageDataUrl } from "./artifactVersionBytes.js";
import { ARTIFACT_WEBVIEW_PARTITION } from "./artifactWebview.js";
import { useFileArtifact } from "./useFileArtifact.js";
import { LiveArtifactView } from "./LiveArtifactView.js";
import { ArtifactCommentActions, ArtifactSelectionComments } from "./ArtifactComments.js";
import { ArtifactConsolePanel, ArtifactConsoleToggle, useArtifactConsole } from "./ArtifactConsole.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { PublishDialog } from "@/publishing/PublishDialog.js";
import { ShareArtifactDialog } from "@/remote-control/ShareArtifactDialog.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

const publishSubjects = new Map<string, { type: "artifact"; taskId: string; artifactId: string; versionHash: string }>();
/** A stable subject object per version, so the dialog does not reload on every render. */
function publishSubject(taskId: string, artifactId: string, versionHash: string) {
  const key = `${taskId}\0${artifactId}\0${versionHash}`;
  let subject = publishSubjects.get(key);
  if (!subject) {
    subject = { type: "artifact", taskId, artifactId, versionHash };
    if (publishSubjects.size > 200) publishSubjects.clear();
    publishSubjects.set(key, subject);
  }
  return subject;
}

function formatTime(value: number): string {
  return new Date(value).toLocaleString("en-US", { dateStyle: "short", timeStyle: "medium" });
}

/** A file artifact: sandboxed view, versions, compare, restore, star, PDF, open and reveal. */
export function FileArtifactView(props: {
  tab: ArtifactSidePaneTab;
  target: FileArtifactTarget;
  isVisible: boolean;
  /** Extra toolbar controls (the side-by-side picker or Close). */
  toolbarExtra?: ReactNode;
}) {
  const { tab, target, isVisible } = props;
  const platform = usePlatform();
  const confirm = useConfirmDialog();
  const { state, shownHash, available, actions } = useFileArtifact(tab, target, isVisible);
  const [compare, setCompare] = useState<{ oldText: string; newText: string } | null>(null);
  const renderedRef = useRef<HTMLDivElement>(null);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [mediaViewerOpen, setMediaViewerOpen] = useState(false);
  // Destinations and publications live on the Local Host, also for remote workspaces (specs/publishing.md).
  const publishingService = useOptionalBaseWorkspaceServices()?.publishingService;
  // HTML artifacts: Rendered / Source (row 1789) and the page's views with copyable links (row 1867).
  const [showSource, setShowSource] = useState(false);
  const [viewAnchor, setViewAnchor] = useState<string | null>(target.anchor ?? null);
  useEffect(() => setViewAnchor(target.anchor ?? null), [target.anchor, target.path]);
  const isHtml = state.summary?.kind === "html";
  const views = useMemo(() => (isHtml && state.entryText !== null ? extractArtifactViews(state.entryText) : []), [isHtml, state.entryText]);
  const shownUrl = state.mountUrl ? withArtifactViewAnchor(state.mountUrl, viewAnchor) : null;
  const artifactConsole = useArtifactConsole(state.mountUrl, consoleOpen);
  const summary = state.summary;
  const sceneExport = useEditableSceneExport(tab, target.path, summary?.artifactId, shownHash, isVisible);
  const isRemote = Boolean(tab.workspaceIdentity?.trim() || tab.remoteSessionId);
  const latestHash = summary?.latestVersionHash ?? null;
  // Encrypted at rest (specs/encrypted-storage.md): no plaintext copy on disk, so no browser copy.
  const encryptedAtRest = state.content?.encryptedAtRest === true;
  const localFile = !isRemote && state.content && !encryptedAtRest && !state.viewingHash && !state.fileMissing ? platform : undefined;
  const pendingCdn = summary?.cdnCandidates.filter((candidate) => !summary.approvedCdnUrls.includes(candidate.url)) ?? [];

  // An image artifact opens in the shared full-screen media viewer (specs/media-viewer.md). The
  // viewer shows the bytes of the version already read, as a data: URL: nothing is fetched again
  // and the artifact sandbox is not involved.
  const imageEntry =
    summary?.kind === "image" && state.content
      ? state.content.files.find((file) => file.path === state.content!.entry)
      : undefined;
  const imageViewerSource = useMemo(() => imageEntry
    ? artifactImageDataUrl(getArtifactMediaType(imageEntry.path), imageEntry.data)
    : null, [imageEntry]);

  if (!available) {
    return <p className="p-4 text-ui-sm text-muted-foreground">Artifacts are not available for this workspace.</p>;
  }


  const exportPdf = async () => {
    if (!platform.artifacts || !summary || !state.content) return;
    if (encryptedAtRest) {
      // The saved PDF is a plaintext file outside the encrypted store (specs/encrypted-storage.md).
      const approved = await confirm({
        title: "Export an unencrypted PDF?",
        description:
          "This artifact is encrypted at rest, but the PDF you save is an ordinary file that is not encrypted. Anyone who can open the folder you choose can read it. Choose a location you trust.",
        confirmLabel: "Choose location…",
      });
      if (!approved) return;
    }
    let url = state.mountUrl;
    if (!url) {
      // Markdown and Mermaid print from the sanitized rendering, without scripts.
      const html = new TextEncoder().encode(
        buildDerivedPrintDocument(summary.title, renderedRef.current?.innerHTML ?? ""),
      );
      const files = [{ path: "print.html", data: html }];
      const mounted = await platform.artifacts.mount({
        scopeKey: summary.taskKey,
        versionHash: await computeArtifactVersionHash("print.html", files),
        entry: "print.html",
        files,
        scriptless: true,
        ...(encryptedAtRest ? { memoryOnly: true } : {}),
        ...(isRemote ? { remoteWorkspace: true } : {}),
      });
      url = mounted.url;
    }
    const result = await platform.artifacts.printToPdf({ url, suggestedName: summary.title });
    if (result.status === "saved") toast(`PDF saved to ${result.path}`);
    else if (result.status === "failed") toast(result.error);
  };

  const openExternally = async () => {
    if (!platform.artifacts || !state.mountUrl) return;
    const approved = await confirm({
      title: "Open artifact in your browser?",
      description:
        "A copy of this version opens in your default browser. It runs there without Orvlet's sandbox and can reach the network.",
      confirmLabel: "Open in browser",
    });
    if (!approved) return;
    const result = await platform.artifacts.openExternal({ url: state.mountUrl });
    if (!result.opened) toast(result.error ?? "The artifact could not be opened");
  };

  const restore = async (hash: string) => {
    const approved = await confirm({
      title: "Restore this version?",
      description: `${target.path} is overwritten with this version. The current content stays in the version history.`,
      confirmLabel: "Restore",
    });
    if (!approved) return;
    try {
      await actions.restore(hash);
      toast("Version restored");
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
    }
  };

  const toggleCompare = async () => {
    if (compare || !shownHash || !latestHash) {
      setCompare(null);
      return;
    }
    const versionIndex = state.versions.findIndex((version) => version.hash === shownHash);
    const baseHash = shownHash === latestHash ? state.versions[versionIndex + 1]?.hash : shownHash;
    if (!baseHash) {
      toast("There is no earlier version to compare with");
      return;
    }
    const [oldText, newText] = await Promise.all([actions.readVersionText(baseHash), actions.readVersionText(latestHash)]);
    if (oldText !== null && newText !== null) setCompare({ oldText, newText });
  };

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="artifact-view" data-quick-quote-surface="artifacts"
      tabIndex={localFile?.previewLocalFile ? 0 : undefined} aria-keyshortcuts={localFile?.previewLocalFile ? "Space" : undefined}
      onKeyDown={(event) => {
        if (!localFile?.previewLocalFile || event.target !== event.currentTarget || event.key !== " " || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        if (!event.repeat) void runNativeMediaFileAction(() => localFile.previewLocalFile!(target.path), "Could not open Quick Look");
      }}>
      {imageViewerSource ? (
        <ImagePreviewDialog
          dialogTestId="media-viewer"
          imageTestId="media-viewer-image"
          initialIndex={0}
          items={[{ src: imageViewerSource, alt: target.title, filename: target.path.split("/").at(-1) ?? target.title }]}
          onOpenChange={setMediaViewerOpen}
          open={mediaViewerOpen}
        />
      ) : null}
      <div className="flex flex-wrap items-center gap-1 border-b border-border px-2 py-1.5">
        <HistoryIcon className="size-3.5 text-muted-foreground" />
        <Select value={toSelectValue(state.viewingHash ?? "")} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); 
            setCompare(null);
            actions.viewVersion(nextValue || null);
          }}>
<SelectTrigger size="sm" className="h-7 max-w-56 text-ui-sm" aria-label="Version" data-testid="artifact-version-select">
<SelectValue />
</SelectTrigger>
<SelectContent>
          <SelectItem value={SELECT_EMPTY_VALUE}>Latest{state.versions[0] ? ` (${formatTime(state.versions[0].createdAt)})` : ""}</SelectItem>
          {state.versions.map((version, index) => (
            <SelectItem value={version.hash} key={`${version.hash}-${version.createdAt}`}>
              v{state.versions.length - index} · {formatTime(version.createdAt)}
              {version.source === "restore" ? " · restored" : ""}
            </SelectItem>
          ))}
        </SelectContent>
</Select>
        {state.viewingHash ? (
          <>
            <Button size="xs" variant="ghost" onClick={() => actions.viewVersion(null)}>
              Back to latest
            </Button>
            {state.viewingHash !== latestHash ? (
              <Button size="xs" variant="outline" data-testid="artifact-restore" onClick={() => void restore(state.viewingHash!)}>
                Restore this version
              </Button>
            ) : null}
          </>
        ) : null}
        <Button size="xs" variant="ghost" data-testid="artifact-compare" onClick={() => void toggleCompare()}>
          <GitCompareIcon className="size-3.5" /> {compare ? "Hide changes" : "Compare"}
        </Button>
        {isHtml && state.entryText !== null ? <ArtifactSourceToggle showingSource={showSource} onChange={setShowSource} /> : null}
        {summary && views.length > 0 ? (
          <ArtifactViewsMenu
            views={views}
            activeAnchor={viewAnchor}
            onSelect={(anchor) => { setShowSource(false); setViewAnchor(anchor); }}
            link={{ taskId: tab.taskId, workspace: tab.workspaceIdentity?.trim() || tab.workspacePath, artifactId: summary.artifactId }}
          />
        ) : null}
        {target.path.endsWith(".scene.svg") ? <Button size="xs" variant="outline" disabled={!sceneExport.available || sceneExport.busy} onClick={() => void sceneExport.save()} data-testid="artifact-export-editable">Save editable scene</Button> : null}
        {/* Review comments (specs/review-feedback.md). */}
        <ArtifactCommentActions tab={tab} path={target.path} versionHash={shownHash} />
        {state.mountUrl && !state.liveDeclaration ? (
          <ArtifactConsoleToggle
            handle={artifactConsole}
            open={consoleOpen}
            onToggle={() => setConsoleOpen((open) => !open)}
          />
        ) : null}
        {props.toolbarExtra}
        <div className="flex-1" />
        <Button
          size="xs"
          variant="ghost"
          aria-label={summary?.starred ? "Unstar" : "Star"}
          data-testid="artifact-star"
          onClick={() => void actions.toggleStar()}
        >
          <StarIcon className={summary?.starred ? "size-3.5 fill-current" : "size-3.5"} />
        </Button>
        {imageViewerSource ? (
          <Button size="xs" variant="ghost" data-testid="artifact-open-media-viewer" onClick={() => setMediaViewerOpen(true)}>
            <Maximize2Icon className="size-3.5" /> Open full screen
          </Button>
        ) : null}
        <Button size="xs" variant="ghost" data-testid="artifact-export-pdf" onClick={() => void exportPdf()}>
          <FileDownIcon className="size-3.5" /> Print / Export PDF
        </Button>
        {summary && shownHash && publishingService ? (
          <Button size="xs" variant="ghost" data-testid="artifact-publish" onClick={() => setPublishOpen(true)}>
            <SendIcon className="size-3.5" /> Publish…
          </Button>
        ) : null}
        {summary && shownHash && platform.setRemoteControlArtifactShare ? (
          <Button size="xs" variant="ghost" data-testid="artifact-share-devices" onClick={() => setShareOpen(true)}>
            <Share2Icon className="size-3.5" /> Share with paired devices…
          </Button>
        ) : null}
        {encryptedAtRest ? (
          <span
            className="inline-flex items-center gap-1 px-1 text-ui-xs text-muted-foreground"
            data-testid="artifact-encrypted-at-rest"
            title="Stored encrypted on this Mac. Open in browser is unavailable because it needs an unencrypted copy on disk."
          >
            <LockIcon className="size-3.5" /> Encrypted at rest
          </span>
        ) : null}
        {state.mountUrl && !encryptedAtRest ? (
          <Button size="xs" variant="ghost" onClick={() => void openExternally()}>
            <ExternalLinkIcon className="size-3.5" /> Open in browser
          </Button>
        ) : null}
        {!isRemote ? <LocalFileActionsMenu path={target.path} platform={localFile ?? { openInFileManager: platform.openInFileManager }} reveal /> : null}
      </div>
      {pendingCdn.length > 0 ? (
        <div className="border-b border-border bg-muted/40 px-3 py-2 text-ui-xs" data-testid="artifact-cdn-notice">
          <p>
            This artifact loads files from {[...new Set(pendingCdn.map((candidate) => candidate.host))].join(", ")}.
            They are blocked. Only these exact files with integrity checks would be allowed.
          </p>
          <Button
            size="xs"
            variant="outline"
            className="mt-1"
            onClick={() => void actions.setApprovedCdnUrls(summary!.cdnCandidates.map((candidate) => candidate.url))}
          >
            Allow these CDN files for this artifact
          </Button>
        </div>
      ) : summary && summary.approvedCdnUrls.length > 0 ? (
        <div className="border-b border-border px-3 py-1 text-ui-xs text-muted-foreground">
          {summary.approvedCdnUrls.length} CDN files allowed.{" "}
          <button type="button" className="underline" onClick={() => void actions.setApprovedCdnUrls([])}>
            Block them again
          </button>
        </div>
      ) : null}
      {state.error ? (
        <p className="border-b border-border px-3 py-1 text-ui-xs text-destructive" data-testid="artifact-error">
          {state.fileMissing ? "The file is no longer available. " : ""}
          {state.error}
        </p>
      ) : null}
      <div className="relative min-h-0 flex-1 overflow-auto">
        {compare ? (
          <DiffViewer
            oldFile={{ name: target.title, contents: compare.oldText }}
            newFile={{ name: target.title, contents: compare.newText }}
          />
        ) : showSource && isHtml && state.entryText !== null ? (
          <ArtifactHtmlSource code={state.entryText} />
        ) : state.mountUrl && state.liveDeclaration && summary ? (
          // Live artifact (specs/live-artifacts.md): bridge, consent and page permissions.
          <LiveArtifactView tab={tab} summary={summary} declaration={state.liveDeclaration} mountUrl={state.mountUrl} />
        ) : state.mountUrl ? (
          <HtmlWidthFrame enabled={summary?.kind === "html"}>
            <webview
              key={state.mountUrl}
              ref={artifactConsole.attach}
              src={shownUrl ?? state.mountUrl}
              partition={ARTIFACT_WEBVIEW_PARTITION}
              className="h-full w-full bg-white"
              data-testid="artifact-webview"
            />
          </HtmlWidthFrame>
        ) : state.entryText !== null && summary?.kind === "markdown" ? (
          <ArtifactSelectionComments tab={tab} path={target.path} versionHash={shownHash} markdownSource={state.entryText}>
            <div ref={renderedRef}>
              <ComparisonArtifactSources content={state.entryText} tab={tab} />
              <MarkdownPreviewContent content={state.entryText} sourceTitle={target.title} sourcePath={target.path} />
            </div>
          </ArtifactSelectionComments>
        ) : state.entryText !== null && summary?.kind === "mermaid" ? (
          <ArtifactSelectionComments tab={tab} path={target.path} versionHash={shownHash}>
            <div ref={renderedRef} className="p-4">
              <MermaidBlock code={state.entryText} />
            </div>
          </ArtifactSelectionComments>
        ) : (
          <p className="p-4 text-ui-sm text-muted-foreground">Loading artifact…</p>
        )}
      </div>
      {consoleOpen && state.mountUrl && !state.liveDeclaration ? <ArtifactConsolePanel handle={artifactConsole} /> : null}
      {summary && shownHash && shareOpen ? (
        <ShareArtifactDialog
          open={shareOpen}
          onOpenChange={setShareOpen}
          subject={{
            taskId: tab.taskId,
            workspacePath: tab.workspacePath,
            ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
            ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
            artifactId: summary.artifactId,
            title: summary.title,
            kind: summary.kind,
            versionHash: shownHash,
          }}
        />
      ) : null}
      {summary && shownHash && publishingService ? (
        <PublishDialog
          open={publishOpen}
          onOpenChange={setPublishOpen}
          title={summary.title}
          subject={publishSubject(tab.taskId, summary.artifactId, shownHash)}
          loadFiles={() => actions.readVersionFiles(shownHash)}
          service={publishingService}
          platform={platform}
        />
      ) : null}
    </div>
  );
}
