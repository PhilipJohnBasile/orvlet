/*
 * Derived from vercel/ai-elements (packages/elements/src/code-block.tsx).
 * Copyright 2023 Vercel, Inc. Licensed under Apache-2.0.
 * Modified by Orvlet: local integration, formatting and adaptations.
 * See THIRD-PARTY-NOTICES.md in the repository root for license and provenance.
 */
"use client";

import { HighlightedFence } from "@/components/ai-elements/highlighted-fence.js";
import { Button } from "../ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";
import { cn } from "../lib/utils.js";
import { CheckIcon, CopyIcon, FileTextIcon, Maximize2Icon, WrapTextIcon } from "lucide-react";
import type { ComponentProps, CSSProperties, HTMLAttributes } from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { BundledTheme } from "@orvlet/shared/native-syntax";
import { CodeViewer } from "@/components/ui/code-viewer.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { FileDisplayIcon, resolveFileDisplayDescriptor } from "@/lib/fileDisplay.js";
import { isMermaidLanguage, shouldRenderMermaidCodeBlock } from "@/lib/mermaidLanguage.js";
import {
  getCurrentMermaidDocumentVisibility,
  resolveMermaidAutoRenderDecision,
} from "@/lib/mermaidRenderBudget.js";
import { MermaidBlock } from "@/components/ai-elements/mermaid-block.js";
import { DiagramPreviewDialog } from "@/components/ai-elements/diagram-preview-dialog.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import type { Theme } from "@/useTheme.js";
import { isChartLanguage } from "@/visualization/chartSpec.js";
import { ChartBlock } from "@/visualization/ChartBlock.js";
import { HtmlWidgetBlock, useHtmlWidgetScope } from "@/visualization/HtmlWidgetBlock.js";
import { isHtmlWidgetLanguage } from "@/visualization/htmlWidget.js";
import { LEARNED_FACTS_PROPOSAL_LANGUAGE, parseLearnedFactsProposal } from "@orvlet/shared/train-and-export";
import { LearnFactsProposalCard } from "@/v4/LearnFactsProposalCard.js";
import { SvgExportActions, type ExportableSvg } from "@/visualization/SvgExportActions.js";
import { VisualizeDataAction } from "@/visualization/VisualizeDataAction.js";
import { resolveTheme } from "@/useTheme.js";
import { InteractiveAnswerBlock } from "@/visualization/InteractiveAnswerBlock.js";
import { A2uiSurfaceBlock } from "@/a2ui/A2uiSurfaceBlock.js";
import { isRepairableAnswerLanguage, repairJsonFencedAnswer } from "@/visualization/interactiveAnswerRepair.js";
import { ORVLET_CODE_SHIKI_THEME, type CodeHighlightTheme } from "@/lib/orvletShikiTheme.js";
import { useActiveCodeThemeState } from "@/lib/useActiveCodeTheme.js";

const DATA_LANGUAGES: ReadonlySet<string> = new Set(["csv", "tsv", "json"]);

// Types
type CodeBlockProps = HTMLAttributes<HTMLDivElement> & {
  code: string;
  language: string;
  enableSyntaxHighlighting?: boolean;
  /** Chat fence: highlight off the main thread and keep streamed code readable (specs/highlight-pipeline.md). */
  workerHighlight?: boolean;
  showLineNumbers?: boolean;
  theme?: CodeHighlightTheme;
  /** When true (default), honors the active Orvlet Code theme Mix-and-Match when applied on `:root`. */
  useOrvletCodeTheme?: boolean;
  /**
   * The subject (store excerpt: only for the Mermaid render branch;
   * `theme` is already the shiki theme highlight, hence the alias appTheme. When missing, Mermaid falls back to `system`.
   */
  appTheme?: Theme;
  wrapLongLines?: boolean;
  fontSizePx?: number;
  renderMermaid?: boolean;
  streaming?: boolean;
  /** Highly independent, and avoids scrolling the Header's Copy/Change buttons together. */
  contentClassName?: string;
  /**
   * The location (CodeViewer is rotated + highlighted, CodeBlock is also revealed:
   * highlights between focusedRange; when focusRequestId changes, it triggers scrolling to that area.
   */
  focusedRange?: { startLine: number; endLine: number } | null;
  focusRequestId?: string;
  /** Marks with a warning color (passed to CodeViewer `markedLines`); compilation feedback cards indicate the lines for the diagnosis. */
  markedLines?: readonly number[];
};

interface CodeBlockContextType {
  code: string;
  /** The rendered chart or diagram, for export (specs/inline-visualization.md). */
  exportable: ExportableSvg | null;
  mermaidPreviewAvailable: boolean;
  openMermaidPreview: () => void;
  toggleWrapLongLines: () => void;
  wrapLongLines: boolean;
}

const LANGUAGE_DISPLAY_FILE_BY_LANGUAGE: Record<string, string> = {
  bash: "script.sh",
  cjs: "index.cjs",
  css: "style.css",
  go: "main.go",
  html: "index.html",
  javascript: "index.js",
  js: "index.js",
  jsx: "component.jsx",
  json: "data.json",
  markdown: "README.md",
  md: "README.md",
  mermaid: "diagram.mmd",
  mmd: "diagram.mmd",
  mjs: "index.mjs",
  plain: "note.txt",
  plaintext: "note.txt",
  python: "main.py",
  py: "main.py",
  rs: "main.rs",
  rust: "main.rs",
  sh: "script.sh",
  shell: "script.sh",
  text: "note.txt",
  toml: "config.toml",
  ts: "index.ts",
  tsx: "component.tsx",
  txt: "note.txt",
  typescript: "index.ts",
  yaml: "config.yaml",
  yml: "config.yml",
  zsh: "script.zsh",
};

function resolveCodeBlockDisplayFile(language: string, displayFile?: string) {
  const normalizedLanguage = language.trim().toLowerCase();
  return (
    displayFile ??
    LANGUAGE_DISPLAY_FILE_BY_LANGUAGE[normalizedLanguage] ??
    `code.${normalizedLanguage || "txt"}`
  );
}

function useDocumentVisibilityRevision(enabled: boolean): number {
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    // The number of common codes and the number of messages flow are equal to the level, not to be Mermaid Block mass registration page visible monitoring.
    if (!enabled) {
      return;
    }

    if (typeof document === "undefined" || typeof document.addEventListener !== "function") {
      return;
    }

    const handleVisibilityChange = () => {
      setRevision((current) => current + 1);
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [enabled]);

  return revision;
}

// Context
const CodeBlockContext = createContext<CodeBlockContextType>({
  code: "",
  exportable: null,
  mermaidPreviewAvailable: false,
  openMermaidPreview: () => {},
  toggleWrapLongLines: () => {},
  wrapLongLines: false,
});

export const CodeBlockContainer = ({
  className,
  language,
  style,
  ...props
}: HTMLAttributes<HTMLDivElement> & { language: string }) => (
  <div
    className={cn(
      "group relative w-full overflow-hidden rounded-xl bg-card text-foreground",
      className,
    )}
    data-language={language}
    style={{
      containIntrinsicSize: "auto 200px",
      contentVisibility: "auto",
      ...style,
    }}
    {...props}
  />
);

export type CodeBlockHeaderProps = HTMLAttributes<HTMLDivElement> & {
  showWrapButton?: boolean;
  displayFile?: string;
  language?: string;
};

export const CodeBlockHeader = ({
  children,
  className,
  displayFile,
  language,
  showWrapButton = true,
  ...props
}: CodeBlockHeaderProps) => {
  const { code } = useContext(CodeBlockContext);
  const languageLabel = language?.trim() || "text";
  const isShortSingleLine = !code.includes("\n") && code.trim().length <= 60;
  const descriptor = resolveFileDisplayDescriptor(
    resolveCodeBlockDisplayFile(languageLabel, displayFile),
  );

  return (
    <div
      className={cn(
        "flex items-center justify-between gap-3 px-3 py-1.5 text-ui-base text-muted-foreground",
        className,
      )}
      {...props}
    >
      {children ?? (
        <>
          <CodeBlockTitle className="min-w-0">
            {descriptor.fileIcon === "document" ? (
              <FileTextIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
            ) : (
              <FileDisplayIcon src={descriptor.fileIconSrc} size={16} className="shrink-0" />
            )}
            <CodeBlockFilename className="truncate lowercase">{languageLabel}</CodeBlockFilename>
          </CodeBlockTitle>
          <CodeBlockActions>
            <CodeBlockExportButtons />
            {isMermaidLanguage(languageLabel) ? (
              <CodeBlockMermaidPreviewButton />
            ) : showWrapButton && !isShortSingleLine ? (
              <CodeBlockWrapButton />
            ) : null}
            <CodeBlockCopyButton />
          </CodeBlockActions>
        </>
      )}
    </div>
  );
};

export const CodeBlockTitle = ({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("flex items-center gap-2", className)} {...props}>
    {children}
  </div>
);

export const CodeBlockFilename = ({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLSpanElement>) => (
  <span className={cn("font-mono", className)} {...props}>
    {children}
  </span>
);

export const CodeBlockActions = ({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("-my-1 -mr-1 flex items-center gap-1", className)} {...props}>
    {children}
  </div>
);

export const CodeBlock = ({
  code,
  enableSyntaxHighlighting = true,
  workerHighlight = false,
  language,
  showLineNumbers = false,
  theme,
  useOrvletCodeTheme = true,
  appTheme,
  wrapLongLines = false,
  fontSizePx = 14,
  renderMermaid = true,
  streaming = false,
  focusedRange = null,
  focusRequestId,
  markedLines,
  className,
  children,
  contentClassName,
  ...props
}: CodeBlockProps) => {
  const { intl } = useOrvletIntl();
  const activeCodeTheme = useActiveCodeThemeState();
  const useActiveCode = useOrvletCodeTheme && activeCodeTheme.active;
  const [isWrapped, setIsWrapped] = useState(wrapLongLines);
  const [mermaidPreviewSvg, setMermaidPreviewSvg] = useState<string | null>(null);
  const [mermaidPreviewOpen, setMermaidPreviewOpen] = useState(false);
  const canRenderMermaidCode = renderMermaid && shouldRenderMermaidCodeBlock(language, code);
  const documentVisibilityRevision = useDocumentVisibilityRevision(canRenderMermaidCode);
  const mermaidAutoRenderDecision = useMemo(() => {
    if (!canRenderMermaidCode) {
      return null;
    }

    return resolveMermaidAutoRenderDecision(code, {
      documentVisibilityState: getCurrentMermaidDocumentVisibility(),
    });
  }, [canRenderMermaidCode, code, documentVisibilityRevision]);
  const shouldRenderMermaid =
    canRenderMermaidCode && mermaidAutoRenderDecision?.shouldRender === true;
  // Charts render wherever Mermaid does (specs/inline-visualization.md).
  const shouldRenderChart = renderMermaid && isChartLanguage(language);
  // HTML widgets run only in assistant answers, after streaming (specs/inline-visualization.md).
  const widgetScope = useHtmlWidgetScope();
  const shouldRenderWidget = renderMermaid && widgetScope !== null && isHtmlWidgetLanguage(language);
  const offerVisualize = renderMermaid && DATA_LANGUAGES.has(language.trim().toLowerCase());
  const [chartExportable, setChartExportable] = useState<ExportableSvg | null>(null);

  useEffect(() => {
    setIsWrapped(wrapLongLines);
  }, [wrapLongLines]);

  const toggleWrapLongLines = useCallback(() => {
    setIsWrapped((current) => !current);
  }, []);

  const openMermaidPreview = useCallback(() => {
    setMermaidPreviewOpen(true);
  }, []);

  useEffect(() => {
    if (!shouldRenderMermaid) {
      setMermaidPreviewSvg(null);
      setMermaidPreviewOpen(false);
    }
  }, [shouldRenderMermaid]);

  useEffect(() => {
    if (!mermaidAutoRenderDecision || mermaidAutoRenderDecision.shouldRender) {
      return;
    }

    logger.debug("[CodeBlock] Mermaid Automatic rendering is over", {
      reason: mermaidAutoRenderDecision.reason,
      ...mermaidAutoRenderDecision.metrics,
    });
  }, [mermaidAutoRenderDecision]);

  const exportable = useMemo<ExportableSvg | null>(() => {
    if (shouldRenderChart) return chartExportable;
    if (shouldRenderMermaid && mermaidPreviewSvg) {
      const dark = typeof window !== "undefined" && resolveTheme(appTheme ?? "system") !== "light";
      return { svg: mermaidPreviewSvg, title: "diagram", background: dark ? "#18181b" : "#ffffff" };
    }
    return null;
  }, [appTheme, chartExportable, mermaidPreviewSvg, shouldRenderChart, shouldRenderMermaid]);

  const contextValue = useMemo(
    () => ({
      code,
      exportable,
      mermaidPreviewAvailable: Boolean(mermaidPreviewSvg),
      openMermaidPreview,
      toggleWrapLongLines,
      wrapLongLines: isWrapped,
    }),
    [code, exportable, isWrapped, mermaidPreviewSvg, openMermaidPreview, toggleWrapLongLines],
  );

  // Cards written in a json fence render natively only when every record parses strictly
  // (specs/intelligent-answers.md, "Cards in a json fence"); anything else stays code.
  const repairedAnswer = useMemo(
    () => (widgetScope && isRepairableAnswerLanguage(language) ? repairJsonFencedAnswer(code) : null),
    [code, language, widgetScope],
  );

  // A model's fact proposal renders as the Learn facts card in a finished assistant answer
  // (specs/learned-facts-row-1639.md, "Learning from a document, a selected page or a chat").
  const isLearnFacts = widgetScope !== null && language.trim().toLowerCase() === LEARNED_FACTS_PROPOSAL_LANGUAGE;
  const learnFactsProposal = useMemo(
    () => (isLearnFacts && renderMermaid ? parseLearnedFactsProposal(code) : null),
    [code, isLearnFacts, renderMermaid],
  );
  if (learnFactsProposal) return <LearnFactsProposalCard proposal={learnFactsProposal} />;
  // A2UI surfaces in an assistant answer (specs/a2ui-surfaces.md); anywhere else the fence stays code.
  if (widgetScope && language.trim().toLowerCase() === "a2ui") {
    return <A2uiSurfaceBlock source={code} sourceLabel="this answer" streaming={streaming}
      stateKey={JSON.stringify([widgetScope.workspaceKey, widgetScope.taskId, widgetScope.responseKey, "a2ui"])}
      refusalAttribution={widgetScope.refusalAttribution}
      scope={widgetScope.responseKey ? { workspaceKey: widgetScope.workspaceKey, sessionId: widgetScope.taskId, responseKey: widgetScope.responseKey, workspacePath: widgetScope.workspacePath } : null} />;
  }

  if (widgetScope && (language.trim().toLowerCase() === "orvlet-ui" || repairedAnswer !== null)) {
    return <InteractiveAnswerBlock source={repairedAnswer ?? code} streaming={repairedAnswer === null && streaming} theme={appTheme}
      scopeKey={JSON.stringify([widgetScope.workspaceKey, widgetScope.taskId, widgetScope.responseKey])}
      refusalAttribution={widgetScope.refusalAttribution} />;
  }

  return (
    <CodeBlockContext.Provider value={contextValue}>
      <CodeBlockContainer className={className} language={language} {...props}>
        {children}
        {isLearnFacts && renderMermaid ? (
          <p className="px-3 pb-1 text-ui-xs text-foreground-subtle" data-testid="learn-facts-invalid">
            This fact proposal is not valid, so it cannot be learned.
          </p>
        ) : null}
        <div
          className={cn(
            "p-2 pt-0 pb-3",
            useActiveCode && activeCodeTheme.independent && !shouldRenderWidget && !shouldRenderChart && !shouldRenderMermaid
              ? "border-t border-border bg-[var(--code-card-bg,var(--color-card))] pt-2 text-[var(--code-fg,var(--color-foreground))]"
              : undefined,
            contentClassName,
          )}
        >
          {shouldRenderWidget ? (
            <HtmlWidgetBlock code={code} scope={widgetScope} />
          ) : shouldRenderChart ? (
            <ChartBlock source={code} theme={appTheme} onExportableChange={setChartExportable} />
          ) : shouldRenderMermaid ? (
            <MermaidBlock
              code={code}
              theme={appTheme}
              onOpenPreview={openMermaidPreview}
              onPreviewSvgChange={setMermaidPreviewSvg}
              // className={cn(children ? "border-t border-border" : null)}
            />
          ) : workerHighlight && !showLineNumbers && !focusedRange && !markedLines ? (
            <HighlightedFence
              code={code}
              language={isHtmlWidgetLanguage(language) ? "html" : language.trim().toLowerCase() === "a2ui" ? "json" : language}
              theme={useActiveCode ? ORVLET_CODE_SHIKI_THEME : theme}
              wrapLongLines={isWrapped}
              fontSizePx={fontSizePx}
            />
          ) : (
            <CodeViewer
              code={code}
              enableSyntaxHighlighting={enableSyntaxHighlighting}
              // A widget shown as source is highlighted as the HTML it is; A2UI messages as JSON.
              language={isHtmlWidgetLanguage(language) ? "html" : language.trim().toLowerCase() === "a2ui" ? "json" : language}
              showLineNumbers={showLineNumbers}
              theme={theme}
              useOrvletCodeTheme={useOrvletCodeTheme}
              wrapLongLines={isWrapped}
              focusedRange={focusedRange}
              focusRequestId={focusRequestId}
              markedLines={markedLines}
              className="bg-transparent"
              fontSizePx={fontSizePx}
              // markdown The external code is bg-card, but CodeViewer Supposed to take @pierre/diffs The background is set background.
              // It is covered only markdown CodeBlock Enter, to avoid the background level of the side bar file preview being changed together.
              style={
                {
                  "--diffs-bg": useActiveCode ? "var(--code-card-bg, var(--color-card))" : "var(--color-card)",
                  "--diffs-light-bg": useActiveCode ? "var(--code-card-bg, var(--color-card))" : "var(--color-card)",
                  "--diffs-dark-bg": useActiveCode ? "var(--code-card-bg, var(--color-card))" : "var(--color-card)",
                  "--diffs-gap-block": "0px",
                } as CSSProperties
              }
            />
          )}
          {offerVisualize ? <VisualizeDataAction className="pt-2" text={code} theme={appTheme} /> : null}
        </div>
        {shouldRenderMermaid && mermaidPreviewSvg ? (
          <DiagramPreviewDialog
            open={mermaidPreviewOpen}
            onOpenChange={setMermaidPreviewOpen}
            svg={mermaidPreviewSvg}
            title={intl.formatMessage({ id: "codeBlock.mermaid.ariaLabel" })}
          />
        ) : null}
      </CodeBlockContainer>
    </CodeBlockContext.Provider>
  );
};

export type CodeBlockWrapButtonProps = ComponentProps<typeof Button>;

export const CodeBlockWrapButton = ({
  "aria-label": ariaLabel,
  children,
  className,
  onClick,
  title,
  ...props
}: CodeBlockWrapButtonProps) => {
  const { toggleWrapLongLines, wrapLongLines } = useContext(CodeBlockContext);
  const { intl } = useOrvletIntl();
  const label = title ?? intl.formatMessage({ id: "codeBlock.wrapLines" });

  return (
    <ControlHintTooltip title={label} side="top">
      <Button
        aria-label={ariaLabel ?? label}
        aria-pressed={wrapLongLines}
        className={cn("shrink-0", wrapLongLines && "bg-muted", className)}
        onClick={(event) => {
          onClick?.(event);
          if (!event.defaultPrevented) {
            toggleWrapLongLines();
          }
        }}
        size="icon-md"
        type="button"
        variant="ghost"
        {...props}
      >
        {children ?? <WrapTextIcon className="size-3.5" />}
      </Button>
    </ControlHintTooltip>
  );
};

/** Copy SVG / Save SVG / Save PNG when the block rendered a chart or diagram. */
export const CodeBlockExportButtons = () => {
  const { exportable } = useContext(CodeBlockContext);
  if (!exportable) return null;
  return <SvgExportActions exportable={exportable} fallbackName="diagram" />;
};

export type CodeBlockMermaidPreviewButtonProps = ComponentProps<typeof Button>;

export const CodeBlockMermaidPreviewButton = ({
  "aria-label": ariaLabel,
  children,
  className,
  onClick,
  title,
  ...props
}: CodeBlockMermaidPreviewButtonProps) => {
  const { intl } = useOrvletIntl();
  const { mermaidPreviewAvailable, openMermaidPreview } = useContext(CodeBlockContext);
  const label = title ?? intl.formatMessage({ id: "codeBlock.mermaid.openPreview" });

  return (
    <ControlHintTooltip title={label} side="top">
      <Button
        aria-label={ariaLabel ?? label}
        className={cn("shrink-0", className)}
        disabled={!mermaidPreviewAvailable}
        onClick={(event) => {
          onClick?.(event);
          if (!event.defaultPrevented) {
            openMermaidPreview();
          }
        }}
        size="icon-md"
        type="button"
        variant="ghost"
        {...props}
      >
        {children ?? <Maximize2Icon className="size-3.5" />}
      </Button>
    </ControlHintTooltip>
  );
};

export type CodeBlockCopyButtonProps = ComponentProps<typeof Button> & {
  onCopy?: () => void;
  onError?: (error: Error) => void;
  timeout?: number;
};

export const CodeBlockCopyButton = ({
  "aria-label": ariaLabel,
  onCopy,
  onError,
  title,
  timeout = 2000,
  children,
  className,
  ...props
}: CodeBlockCopyButtonProps) => {
  const [isCopied, setIsCopied] = useState(false);
  const timeoutRef = useRef<number>(0);
  const { code } = useContext(CodeBlockContext);
  const { intl } = useOrvletIntl();
  const label = title ?? intl.formatMessage({ id: "codeBlock.copyCode" });

  const copyToClipboard = useCallback(async () => {
    if (typeof window === "undefined" || !navigator?.clipboard?.writeText) {
      onError?.(new Error("Clipboard API not available"));
      return;
    }

    try {
      if (!isCopied) {
        await navigator.clipboard.writeText(code);
        setIsCopied(true);
        onCopy?.();
        timeoutRef.current = window.setTimeout(() => setIsCopied(false), timeout);
      }
    } catch (error) {
      onError?.(error as Error);
    }
  }, [code, onCopy, onError, timeout, isCopied]);

  useEffect(
    () => () => {
      window.clearTimeout(timeoutRef.current);
    },
    [],
  );

  const Icon = isCopied ? CheckIcon : CopyIcon;

  return (
    <ControlHintTooltip title={label} side="top">
      <Button
        aria-label={ariaLabel ?? label}
        className={cn("shrink-0", className)}
        onClick={copyToClipboard}
        size="icon-md"
        type="button"
        variant="ghost"
        {...props}
      >
        {children ?? <Icon className="size-3.5" />}
      </Button>
    </ControlHintTooltip>
  );
};

export type CodeBlockLanguageSelectorProps = ComponentProps<typeof Select>;

export const CodeBlockLanguageSelector = (props: CodeBlockLanguageSelectorProps) => (
  <Select {...props} />
);

export type CodeBlockLanguageSelectorTriggerProps = ComponentProps<typeof SelectTrigger>;

export const CodeBlockLanguageSelectorTrigger = ({
  className,
  ...props
}: CodeBlockLanguageSelectorTriggerProps) => (
  <SelectTrigger
    className={cn("h-7 border-none bg-transparent px-2 text-ui-base shadow-none", className)}
    size="sm"
    {...props}
  />
);

export type CodeBlockLanguageSelectorValueProps = ComponentProps<typeof SelectValue>;

export const CodeBlockLanguageSelectorValue = (props: CodeBlockLanguageSelectorValueProps) => (
  <SelectValue {...props} />
);

export type CodeBlockLanguageSelectorContentProps = ComponentProps<typeof SelectContent>;

export const CodeBlockLanguageSelectorContent = ({
  align = "end",
  ...props
}: CodeBlockLanguageSelectorContentProps) => <SelectContent align={align} {...props} />;

export type CodeBlockLanguageSelectorItemProps = ComponentProps<typeof SelectItem>;

export const CodeBlockLanguageSelectorItem = (props: CodeBlockLanguageSelectorItemProps) => (
  <SelectItem {...props} />
);
