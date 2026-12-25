import type { MarkdownSelectionTarget } from "@/lib/conversationSelectionReference.js";
/* eslint-disable max-lines -- PreviewPane content router handles text, images, media, Office, PDF and PPTX rendering at once. */
import type { BundledTheme } from "@orvlet/shared/native-syntax";
import { lazy, Suspense, useMemo, type Ref, type SyntheticEvent, type UIEventHandler } from "react";
import type { FileBinaryPreview, FileMediaPreview, FileTextSlice } from "@orvlet/shared";
import { inferCodeLanguage } from "@/lib/codeViewer.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { CodePreviewSettings } from "@/store/index.js";
import type { CodeCommentLabels } from "@/components/ui/code-viewer.js";
import { JsonTreePreview, isJsonTreePath } from "@/JsonTreePreview.js";
import { DelimitedTablePreview, isDelimitedTablePath } from "@/DelimitedTablePreview.js";
import { MarkdownPreviewContent } from "@/previewPaneMarkdownContent.js";
import { CodeContent, type CodeViewerExtras } from "@/previewPaneCodeContent.js";
import { ImagePreviewContent, SvgPreviewContent } from "@/previewPaneImageContent.js";
import { PreviewPaneMediaContent } from "@/previewPaneMediaContent.js";
import { MediaCredentialsBar, base64ToBytes } from "@/components/MediaCredentialsBar.js";
import { isSoundProjectPath } from "@/lib/soundProjectPreview.js";
import { PdfPreviewContent } from "@/previewPanePdfContent.js";
import { PptxPreviewContent } from "@/previewPanePptxContent.js";
import { PatchFallbackContent } from "@/previewPanePatchFallbackContent.js";
import { DiffViewer } from "@/components/ui/diff-viewer.js";
import type { PdfViewerLabels, PdfViewerSource } from "@/components/ui/pdf-viewer.js";
import type { PptxPreviewViewerLabels } from "@/components/ui/pptx-preview-viewer.js";
import type { CodeCommentPreview, CodeCommentRange } from "@/lib/codeCommentContext.js";
import type { Theme } from "@/useTheme.js";
import type { OfficeFilePreviewKind } from "@/lib/officeFilePreview.js";
import type { ExtendedFilePreviewKind } from "@orvlet/shared/extended-file-preview";
import { PreviewPaneOfficeContent } from "@/previewPaneOfficeContent.js";
import { PreviewPaneExtendedContent } from "@/previewPaneExtendedContent.js";
import { PreviewPaneLargeFileContent } from "@/previewPaneLargeFileContent.js";
import type { PptxElementReferenceSource } from "@/lib/pptxElementReference.js";
import type { MediaCodeViewerSource, PptxReferencePreviewNavigation } from "@/lib/codeViewer.js";
import { resolveCodeReviewContentProjection } from "@/previewPaneCodeReview.js";
import { NotebookFilePreview } from "@/review/NotebookView.js";

const SplatPreviewContent = lazy(() =>
  import("@/previewPaneSplatContent.js").then((m) => ({ default: m.SplatPreviewContent })),
);
const SoundProjectPreviewContent = lazy(() =>
  import("@/previewPaneSoundContent.js").then((m) => ({ default: m.SoundProjectPreviewContent })),
);

interface PreviewPaneContentProps {
  source: CodeViewerSource;
  filePreview: FileTextSlice | null;
  fileTooLarge: boolean;
  loadingInitial: boolean;
  loadingImagePreview: boolean;
  imagePreview: FileMediaPreview | null;
  mediaSource: MediaCodeViewerSource | null;
  loadingMediaPreview: boolean;
  mediaPreviewUrl: string | null;
  onMediaError: (event: SyntheticEvent<HTMLMediaElement>) => void;
  onMediaLoadedMetadata: (event: SyntheticEvent<HTMLMediaElement>) => void;
  loadingPdfPreview: boolean;
  pdfViewerSource: PdfViewerSource | null;
  pdfViewerLabels: PdfViewerLabels;
  loadingOfficePreview: boolean;
  officePreview: FileBinaryPreview | null;
  officePreviewKind: OfficeFilePreviewKind | null;
  loadingExtendedPreview?: boolean;
  extendedPreview?: FileBinaryPreview | null;
  extendedPreviewKind?: ExtendedFilePreviewKind | null;
  readFileRange?: (params: { path: string; offset: number; length: number }) => Promise<Uint8Array>;
  loadingSplatPreview: boolean;
  splatPreview: FileBinaryPreview | null;
  loadingPptxPreview: boolean;
  pptxPreviewData: ArrayBuffer | null;
  pptxViewerLabels: PptxPreviewViewerLabels;
  pptxReferenceSource: PptxElementReferenceSource | null;
  pptxReferenceNavigation: PptxReferencePreviewNavigation | null;
  pptxReferenceNavigationReady: boolean;
  error: string | null;
  codePreviewSettings: CodePreviewSettings;
  codeTheme: BundledTheme;
  resolvedTheme: "light" | "dark";
  /** Theme injection (passed in from the store): passed to the markdown/mermaid preview; defaults to `system`. */
  theme?: Theme;
  workspacePath?: string;
  onOpenBrowserUrl?: (url: string) => void;
  onSaveMarkdownTask?: (before: string, after: string) => void;
  markdownSelectionTarget?: MarkdownSelectionTarget;
  markdownViewMode: "preview" | "code";
  svgViewMode: "preview" | "code";
  wrapLongLines: boolean;
  codeComments: readonly CodeCommentPreview[];
  enableCodeLineSelection?: boolean;
  enableCodeGutterUtility?: boolean;
  codeCommentLabels: CodeCommentLabels;
  onSubmitCodeComment?: (params: {
    range: CodeCommentRange;
    selectedText: string;
    comment: string;
  }) => void;
  onDeleteCodeComment?: (commentId: string) => void;
  onScroll?: UIEventHandler<HTMLDivElement>;
  scrollContainerRef?: Ref<HTMLDivElement>;
  /** Go to line and blame for plain file sources (specs/review-and-diff.md). */
  viewerExtras?: CodeViewerExtras;
  /** Reads a media file's bytes when the user asks to verify its Content Credentials. */
  readMediaBytes?: (path: string) => Promise<Uint8Array>;
  /** Changes when the previewed media file changes on disk; drops an earlier verification result. */
  mediaReloadGeneration?: number;
}

function ImageCredentials({ dataBase64 }: { dataBase64: string }) {
  const bytes = useMemo(() => base64ToBytes(dataBase64), [dataBase64]);
  return <MediaCredentialsBar bytes={bytes} />;
}

function isSvgPath(path?: string): boolean {
  return path?.toLowerCase().endsWith(".svg") ?? false;
}

function getPreviewPaneErrorTextClass(
  error: string | null,
  fileMissingMessage: string,
): "text-destructive" | "text-foreground-subtlest" {
  return error === fileMissingMessage ? "text-foreground-subtlest" : "text-destructive";
}

export function PreviewPaneContent({
  source,
  filePreview,
  fileTooLarge,
  loadingInitial,
  loadingImagePreview,
  imagePreview,
  mediaSource,
  loadingMediaPreview,
  mediaPreviewUrl,
  onMediaError,
  onMediaLoadedMetadata,
  readMediaBytes,
  mediaReloadGeneration = 0,
  loadingPdfPreview,
  pdfViewerSource,
  pdfViewerLabels,
  loadingOfficePreview,
  officePreview,
  officePreviewKind,
  loadingExtendedPreview = false,
  extendedPreview = null,
  extendedPreviewKind = null,
  readFileRange,
  loadingSplatPreview,
  splatPreview,
  loadingPptxPreview,
  pptxPreviewData,
  pptxViewerLabels,
  pptxReferenceSource,
  pptxReferenceNavigation,
  pptxReferenceNavigationReady,
  error,
  codePreviewSettings,
  codeTheme,
  resolvedTheme,
  theme,
  workspacePath,
  onOpenBrowserUrl,
  markdownSelectionTarget,
  onSaveMarkdownTask,
  markdownViewMode,
  svgViewMode,
  wrapLongLines,
  codeComments,
  enableCodeLineSelection = false,
  enableCodeGutterUtility = false,
  codeCommentLabels,
  onSubmitCodeComment,
  onDeleteCodeComment,
  onScroll,
  scrollContainerRef,
  viewerExtras,
}: PreviewPaneContentProps) {
  const { intl } = useOrvletIntl();
  const fileMissingMessage = intl.formatMessage({ id: "codeViewer.fileMissing" });
  const mediaLabels = {
    loading: intl.formatMessage({ id: "codeViewer.loadingMedia" }),
    unavailable: intl.formatMessage({ id: "codeViewer.mediaUnavailable" }),
    unsupported: intl.formatMessage({ id: "codeViewer.mediaUnsupported" }),
  };
  const multiFileDiffFiles = useMemo(() => {
    if (source.type !== "multi-file-diff") {
      return null;
    }

    // DiffViewer is a memo component, so it re-renders when the preview pane's parent scrolls or its state updates.
    // The JSX passes new oldFile/newFile objects each time, forcing diff to re-render.
    return {
      oldFile: {
        name: source.path ?? source.title,
        contents: source.beforeContent,
        cacheKey: `old:${source.path ?? source.title}:${source.beforeContent.length}:${source.beforeContent.slice(0, 100)}:${source.beforeContent.slice(-100)}`,
      },
      newFile: {
        name: source.path ?? source.title,
        contents: source.afterContent,
        cacheKey: `new:${source.path ?? source.title}:${source.afterContent.length}:${source.afterContent.slice(0, 100)}:${source.afterContent.slice(-100)}`,
      },
    };
  }, [
    source.type,
    source.type === "multi-file-diff" ? source.afterContent : null,
    source.type === "multi-file-diff" ? source.beforeContent : null,
    source.type === "multi-file-diff" ? source.path : null,
    source.type === "multi-file-diff" ? source.title : null,
  ]);

  if (source.type === "patch") {
    return (
      // The bottom branch: patch No longer markdown/code/image, But it still needs independent rendering.
      <PatchFallbackContent
        patch={source.patch}
        codePreviewSettings={codePreviewSettings}
        resolvedTheme={resolvedTheme}
        sourcePath={source.path}
        sourceTitle={source.title}
      />
    );
  }

  if (source.type === "multi-file-diff" && multiFileDiffFiles) {
    return (
      <DiffViewer
        oldFile={multiFileDiffFiles.oldFile}
        newFile={multiFileDiffFiles.newFile}
        diffClassName="block"
        fontSizePx={codePreviewSettings.fontSizePx}
        lightTheme={codePreviewSettings.lightTheme}
        darkTheme={codePreviewSettings.darkTheme}
        themeType={resolvedTheme}
      />
    );
  }

  if (source.type === "text") {
    const isMarkdownSource = source.language === "markdown";
    const isSvgSource = isSvgPath(source.path);
    if (isMarkdownSource && markdownViewMode === "preview") {
      return (
        <MarkdownPreviewContent
          selectionTarget={markdownSelectionTarget}
          sourceKey={
            source.path ??
            JSON.stringify([source.title, source.type === "text" ? source.content : ""])
          }
          sourceTitle={source.path ?? source.title}
          sourcePath={source.path}
          content={source.content}
          workspacePath={workspacePath}
          loadRemoteImagesByDefault
          theme={theme}
          codePreviewSettings={codePreviewSettings}
          onOpenBrowserUrl={onOpenBrowserUrl}
        />
      );
    }

    if (isSvgSource && svgViewMode === "preview") {
      return <SvgPreviewContent title={source.title} svgContent={source.content} />;
    }

    return (
      <CodeContent
        code={source.content}
        language={source.language}
        codePreviewSettings={codePreviewSettings}
        codeTheme={codeTheme}
        theme={theme}
        wrapLongLines={wrapLongLines}
        comments={codeComments}
        enableLineSelection={enableCodeLineSelection}
        enableGutterUtility={enableCodeGutterUtility}
        labels={codeCommentLabels}
        onSubmitCodeComment={onSubmitCodeComment}
        onDeleteCodeComment={onDeleteCodeComment}
        onScroll={onScroll}
        scrollContainerRef={scrollContainerRef}
      />
    );
  }

  if (source.type === "image") {
    if (loadingImagePreview || (!error && !imagePreview)) {
      return (
        <div className="p-3 text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "codeViewer.loadingImage" })}
        </div>
      );
    }

    if (error || !imagePreview) {
      const errorMessage = error ?? intl.formatMessage({ id: "codeViewer.imageUnavailable" });
      return (
        <div
          className={`p-3 text-ui-base ${
            error ? getPreviewPaneErrorTextClass(error, fileMissingMessage) : "text-destructive"
          }`}
        >
          {errorMessage}
        </div>
      );
    }

    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1">
          <ImagePreviewContent
            title={source.title}
            imageSource={`data:${imagePreview.mediaType};base64,${imagePreview.dataBase64}`}
            sourcePath={source.path}
          />
        </div>
        {imagePreview.mediaType === "image/svg+xml" ? null : <ImageCredentials dataBase64={imagePreview.dataBase64} />}
      </div>
    );
  }

  if (source.type === "media" && mediaSource) {
    const content = (
      <PreviewPaneMediaContent
        error={error}
        labels={mediaLabels}
        loading={loadingMediaPreview}
        onMediaError={onMediaError}
        onMediaLoadedMetadata={onMediaLoadedMetadata}
        source={mediaSource}
        url={mediaPreviewUrl}
      />
    );
    if (mediaSource.kind !== "audio" || !readMediaBytes || !mediaSource.path) return content;
    const audioPath = mediaSource.path;
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1">{content}</div>
        <MediaCredentialsBar key={`${audioPath}:${mediaReloadGeneration}`} loadBytes={() => readMediaBytes(audioPath)} />
      </div>
    );
  }

  if (source.type === "splat") {
    if (loadingSplatPreview || (!error && !splatPreview)) {
      return (
        <div className="p-3 text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "codeViewer.loadingImage" })}
        </div>
      );
    }
    if (error || !splatPreview) {
      return (
        <div className="p-3 text-ui-base text-destructive" role="alert">
          {error ?? "The 3D splat could not be read."}
        </div>
      );
    }
    return (
      <Suspense fallback={null}>
        <SplatPreviewContent
          bytes={base64ToBytes(splatPreview.dataBase64)}
          error={null}
          loading={false}
          title={source.title}
        />
      </Suspense>
    );
  }

  if (source.type === "pdf") {
    if (loadingPdfPreview || (!error && !pdfViewerSource)) {
      return (
        <div className="p-3 text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "codeViewer.loadingPdf" })}
        </div>
      );
    }

    if (error || !pdfViewerSource) {
      const errorMessage = error ?? intl.formatMessage({ id: "codeViewer.pdfUnavailable" });
      return (
        <div
          className={`p-3 text-ui-base ${
            error ? getPreviewPaneErrorTextClass(error, fileMissingMessage) : "text-destructive"
          }`}
        >
          {errorMessage}
        </div>
      );
    }

    return <PdfPreviewContent source={pdfViewerSource} labels={pdfViewerLabels} />;
  }

  if (source.type === "file" && officePreviewKind) {
    return (
      <PreviewPaneOfficeContent
        error={error}
        kind={officePreviewKind}
        loading={loadingOfficePreview}
        onOpenBrowserUrl={onOpenBrowserUrl}
        preview={officePreview}
        resolvedTheme={resolvedTheme}
        sourcePath={source.path}
      />
    );
  }

  if (source.type === "file" && extendedPreviewKind) {
    return (
      <PreviewPaneExtendedContent
        error={error}
        kind={extendedPreviewKind}
        loading={loadingExtendedPreview}
        onOpenBrowserUrl={onOpenBrowserUrl}
        preview={extendedPreview}
        resolvedTheme={resolvedTheme}
        sourcePath={source.path}
      />
    );
  }

  if (source.type === "pptx") {
    if (loadingPptxPreview || (!error && !pptxPreviewData)) {
      return (
        <div className="p-3 text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "codeViewer.loadingPptx" })}
        </div>
      );
    }

    if (error || !pptxPreviewData) {
      const errorMessage = error ?? intl.formatMessage({ id: "codeViewer.pptxUnavailable" });
      return (
        <div
          className={`p-3 text-ui-base ${
            error ? getPreviewPaneErrorTextClass(error, fileMissingMessage) : "text-destructive"
          }`}
        >
          {errorMessage}
        </div>
      );
    }

    return (
      <PptxPreviewContent
        data={pptxPreviewData}
        labels={pptxViewerLabels}
        fileName={source.path}
        onOpenBrowserUrl={onOpenBrowserUrl}
        {...(pptxReferenceSource ? { referenceSource: pptxReferenceSource } : {})}
        {...(pptxReferenceNavigation ? { referenceNavigation: pptxReferenceNavigation } : {})}
        referenceNavigationReady={pptxReferenceNavigationReady}
      />
    );
  }

  if (loadingInitial && !filePreview) {
    return (
      <div className="p-3 text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id: "codeViewer.loadingFile" })}
      </div>
    );
  }

  if (error && !filePreview) {
    return (
      <div
        className={`p-3 text-ui-base ${getPreviewPaneErrorTextClass(error, fileMissingMessage)}`}
      >
        {error}
      </div>
    );
  }

  if (fileTooLarge) {
    return (
      <div className="p-3 text-ui-base text-foreground-subtle">
        This file exceeds the 16 MiB preview limit. Open it in another editor to view the entire file.
      </div>
    );
  }

  if (!filePreview) {
    return null;
  }

  if (filePreview.isBinary) {
    return (
      <div className="p-3 text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id: "codeViewer.binary" })}
      </div>
    );
  }

  if (filePreview.content.length === 0) {
    return (
      <div className="p-3 text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id: "codeViewer.empty" })}
      </div>
    );
  }

  if (source.type === "file" && filePreview.truncated) {
    if (readFileRange) {
      return (
        <PreviewPaneLargeFileContent
          key={source.path}
          path={source.path}
          initialSlice={filePreview}
          readFileRange={readFileRange}
          wrapLongLines={wrapLongLines}
          fontSizePx={codePreviewSettings?.fontSizePx}
        />
      );
    }
    return (
      <div className="p-3 text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id: "codeViewer.fileTooLarge" })}
      </div>
    );
  }

  const fileLanguage = inferCodeLanguage(source.path, filePreview.content);
  const codeReviewProjection =
    source.type === "code-review"
      ? resolveCodeReviewContentProjection(source, filePreview.content)
      : null;
  const isMarkdownFile = fileLanguage === "markdown";
  const isSvgFile = isSvgPath(source.path);
  if (source.type !== "code-review" && isMarkdownFile && markdownViewMode === "preview") {
    return (
      <MarkdownPreviewContent
        selectionTarget={markdownSelectionTarget}
        sourceKey={source.path ?? source.title}
        sourceTitle={source.path ?? source.title}
        sourcePath={source.path}
        content={filePreview.content}
        onSaveTask={onSaveMarkdownTask}
        workspacePath={workspacePath}
        loadRemoteImagesByDefault
        onOpenBrowserUrl={onOpenBrowserUrl}
      />
    );
  }

  if (source.type !== "code-review" && isSvgFile && svgViewMode === "preview") {
    return <SvgPreviewContent title={source.title} svgContent={filePreview.content} />;
  }

  const fileCodeContent = (
    <CodeContent
      code={filePreview.content}
      language={fileLanguage}
      codePreviewSettings={codePreviewSettings}
      codeTheme={codeTheme}
      theme={theme}
      wrapLongLines={wrapLongLines}
      comments={codeReviewProjection?.inlineComments ?? codeComments}
      topComment={codeReviewProjection?.topComment}
      topCommentShowRange={false}
      topCommentNotice={
        codeReviewProjection?.targetLineOutOfRange
          ? intl.formatMessage({ id: "codeViewer.review.targetLineMissing" })
          : undefined
      }
      focusedRange={codeReviewProjection?.focusedRange}
      focusRequestId={source.type === "code-review" ? source.review.requestId : undefined}
      enableLineSelection={source.type === "code-review" ? false : enableCodeLineSelection}
      enableGutterUtility={source.type === "code-review" ? false : enableCodeGutterUtility}
      labels={codeCommentLabels}
      onSubmitCodeComment={source.type === "code-review" ? undefined : onSubmitCodeComment}
      onDeleteCodeComment={source.type === "code-review" ? undefined : onDeleteCodeComment}
      onScroll={onScroll}
      scrollContainerRef={scrollContainerRef}
      viewerExtras={viewerExtras}
    />
  );

  // A sound project file shows its timeline, assets and playback (specs/sound-timeline.md "Desktop
  // preview"); any other text falls back to the code view.
  if (source.type === "file" && readMediaBytes && source.path && isSoundProjectPath(source.path)) {
    return (
      <Suspense fallback={fileCodeContent}>
        <SoundProjectPreviewContent
          content={filePreview.content}
          path={source.path}
          readBytes={readMediaBytes}
          fallback={fileCodeContent}
        />
      </Suspense>
    );
  }

  if (source.type === "file" && source.path?.toLowerCase().endsWith(".ipynb") && !filePreview.truncated && filePreview.offset === 0) {
    return <NotebookFilePreview key={source.path} content={filePreview.content} source={fileCodeContent} />;
  }

  if (source.type === "file" && isDelimitedTablePath(source.path)) {
    return <DelimitedTablePreview content={filePreview.content} path={source.path} source={fileCodeContent} />;
  }

  if (source.type === "file" && isJsonTreePath(source.path)) {
    return (
      <JsonTreePreview
        content={filePreview.content}
        source={fileCodeContent}
        file={{
          path: source.path!,
          ...(source.workspacePath ?? workspacePath ? { workspacePath: (source.workspacePath ?? workspacePath)! } : {}),
          ...(source.workspaceIdentity ? { workspaceIdentity: source.workspaceIdentity } : {}),
          ...(source.workspaceRemoteSessionId ? { remoteSessionId: source.workspaceRemoteSessionId } : {}),
        }}
      />
    );
  }

  return fileCodeContent;
}
