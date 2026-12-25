/*
 * Derived from vercel/ai-elements (packages/elements/src/message.tsx).
 * Copyright 2023 Vercel, Inc. Licensed under Apache-2.0.
 * Modified by Orvlet: local integration, formatting and adaptations.
 * See THIRD-PARTY-NOTICES.md in the repository root for license and provenance.
 */
"use client";

import { normalizeBackslashMath } from "@/lib/mathDelimiters.js";
import { installKatexCopyHandler } from "@/lib/katexTex.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { Button } from "../ui/button.js";
import { ButtonGroup, ButtonGroupText } from "../ui/button-group.js";
import { cn } from "../lib/utils.js";
import {
  cjk,
  code,
  createMathPlugin,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  Streamdown,
} from "@/lib/orvletMarkdown.js";
import { mermaid } from "@/lib/lazyMermaidPlugin.js";
import type { EditorInfo, FileStat, OpenInEditorOptions } from "@orvlet/shared";
import { taskListMarkerOffset } from "@orvlet/shared/markdown-task-edits";
import type { MarkdownLinkDefinitions } from "@orvlet/shared/markdown-chunks";
import type { UIMessage } from "ai";
import { ChevronLeftIcon, ChevronRightIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import type {
  ComponentProps,
  ErrorInfo,
  HTMLAttributes,
  MouseEvent as ReactMouseEvent,
  ReactElement,
  ReactNode,
} from "react";
import {
  Component,
  createContext,
  forwardRef,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useMemo,
  useState,
} from "react";
import type { BundledTheme } from "@orvlet/shared/native-syntax";
import type { Pluggable, PluggableList } from "unified";
import { CodeBlock, CodeBlockHeader } from "@/components/ai-elements/code-block.js";
import { useHtmlWidgetScope } from "@/visualization/HtmlWidgetBlock.js";
import {
  AnswerImageRendererContext,
  type AnswerImageRenderer,
} from "@/visualization/InteractiveAnswerBoard.js";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu.js";
import { chatStaticProsePlugin, ChatStaticProse, isExternalWebHref, messageLinkClassName, messageMarkdownHeadingClassNames } from "./message-static-prose.js";
import { MarkdownBlockquote } from "@/components/ai-elements/markdown-blockquote.js";
import {
  MarkdownListItem,
  MarkdownOrderedList,
  MarkdownUnorderedList,
} from "@/components/ai-elements/markdown-list.js";
import {
  MarkdownTable,
  MarkdownTableBody,
  MarkdownTableCell,
  MarkdownTableHead,
  MarkdownTableHeader,
  MarkdownTableRow,
} from "@/components/ai-elements/markdown-table.js";
import {
  MarkdownImage,
  MarkdownImageParagraph,
  normalizeConsecutiveMarkdownImageBlocks,
  type MarkdownImageProps,
} from "@/components/ai-elements/markdown-image.js";
import { STREAMDOWN_CONTROLS } from "@/components/ai-elements/streamdown-controls.js";
import { useWebLinkRouting } from "@/hooks/useWebLinkRouting.js";
import { tryOpenReviewCommitLink } from "@/GitPane/reviewCommitLinks.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { fileLinkPreviewSource } from "@/lib/codeViewerSource.js";
import { persistLastSelectedEditorId, readLastSelectedEditorId } from "@/lib/editorPreference.js";
import {
  FileDisplayIcon,
  FOLDER_FILE_ICON_SRC,
  resolveFileDisplayDescriptor,
} from "@/lib/fileDisplay.js";
import {
  type MarkdownFileLinkLineRange,
  normalizeWorkspaceRelativeFilePath,
  parseMarkdownFileLinkTarget,
  resolveMarkdownFileLink,
} from "@/lib/markdownFileLink.js";
import { stripBalancedAssistantPathQuotes } from "@/lib/assistantPathQuotes.js";
import { getPathLeaf } from "@/lib/path.js";
import {
  decodeInternalReferenceHref,
  encodeInternalReferenceHref,
  resolveInternalReferenceLink,
} from "@/lib/internalReferenceLinks.js";
import { requestOpenTerminalLink } from "@/lib/terminalLink.js";
import { useV4SplitPaneEntry } from "@/v4/splitPaneEntryContext.js";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";
import { getWorkspaceFileRelativePath } from "@/workspace-file-tree/model.js";
import { resolveWorkspaceEditorSelection } from "@/lib/workspaceEditorSelection.js";
import { sortInstalledEditorsForFileTree } from "@/workspace-file-tree/helpers.js";
import type { CodePreviewSettings } from "@/lib/codePreviewSettings.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { useOrvletStore } from "@/store/StoreProvider.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOptionalPlatform, usePlatform } from "@/hooks/usePlatform.js";
import { useFileContextActions } from "@/hooks/useFileContextActions.js";
import { useWorkspaceOpenInEditorTarget } from "@/hooks/useWorkspaceOpenInEditorTarget.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import type { Theme } from "@/useTheme.js";
import { createOrvletFileCitationRemarkPlugin } from "@/lib/orvletFileCitationRemarkPlugin.js";
import { githubAlertRehypePlugin } from "@/lib/githubAlertRehypePlugin.js";
import { windowsFileLinkEscapeRemarkPlugin } from "@/lib/windowsFileLinkEscapeRemarkPlugin.js";
import { projectOrvletFileCitations } from "@/lib/orvletFileCitation.js";
import { normalizeMarkdownCjkBareUrls } from "@/lib/markdownCjkBareUrl.js";
import { hasInteractiveAnswerFence } from "@/visualization/interactiveAnswerIdentity.js";
import { rewriteMarkdownArtifactImageSources } from "@orvlet/shared";

export type MessageProps = HTMLAttributes<HTMLDivElement> & {
  from: UIMessage["role"];
};

export const Message = ({ className, from, ...props }: MessageProps) => (
  <div
    className={cn(
      "group flex w-full flex-col gap-2",
      from === "user" ? "is-user ml-auto justify-end" : "is-assistant",
      className,
    )}
    {...props}
  />
);

export type MessageContentProps = HTMLAttributes<HTMLDivElement>;

export const MessageContent = ({ children, className, ...props }: MessageContentProps) => (
  <div
    className={cn(
      "flex w-fit min-w-0 max-w-full flex-col gap-2 overflow-hidden text-ui-base",
      "group-[.is-user]:ml-auto group-[.is-user]:rounded-xl group-[.is-user]:border group-[.is-user]:border-border group-[.is-user]:bg-card group-[.is-user]:px-4 group-[.is-user]:py-3 group-[.is-user]:text-foreground group-[.is-user]:shadow-2xs dark:group-[.is-user]:bg-secondary dark:group-[.is-user]:shadow-none",
      "group-[.is-assistant]:text-foreground",
      className,
    )}
    {...props}
  >
    {children}
  </div>
);

export type MessageActionsProps = ComponentProps<"div">;

export const MessageActions = ({ className, children, ...props }: MessageActionsProps) => (
  <div className={cn("flex items-center gap-1", className)} {...props}>
    {children}
  </div>
);

export type MessageActionProps = ComponentProps<typeof Button> & {
  tooltip?: string;
  label?: string;
};

export const MessageAction = ({
  tooltip,
  children,
  label,
  variant = "ghost",
  size = "icon-sm",
  ...props
}: MessageActionProps) => {
  // Round 2 (finding 5): at wide conversation widths the action shows its name; icon-only otherwise (name in the tooltip).
  const { className: buttonClassName, ...buttonProps } = props;
  const button = (
    <Button
      size={size}
      type="button"
      variant={variant}
      className={cn("@4xl/conversation:w-auto @4xl/conversation:gap-1 @4xl/conversation:px-1.5", buttonClassName)}
      {...buttonProps}
    >
      {children}
      <span className="sr-only @4xl/conversation:not-sr-only @4xl/conversation:text-ui-sm @4xl/conversation:text-foreground-subtle">{label || tooltip}</span>
    </Button>
  );

  if (tooltip) {
    return (
      <ControlHintTooltip title={tooltip} side="bottom">
        {button}
      </ControlHintTooltip>
    );
  }

  return button;
};

interface MessageBranchContextType {
  currentBranch: number;
  totalBranches: number;
  goToPrevious: () => void;
  goToNext: () => void;
  branches: ReactElement[];
  setBranches: (branches: ReactElement[]) => void;
}

const MessageBranchContext = createContext<MessageBranchContextType | null>(null);

const useMessageBranch = () => {
  const context = useContext(MessageBranchContext);

  if (!context) {
    throw new Error("MessageBranch components must be used within MessageBranch");
  }

  return context;
};

export type MessageBranchProps = HTMLAttributes<HTMLDivElement> & {
  defaultBranch?: number;
  onBranchChange?: (branchIndex: number) => void;
};

export const MessageBranch = ({
  defaultBranch = 0,
  onBranchChange,
  className,
  ...props
}: MessageBranchProps) => {
  const [currentBranch, setCurrentBranch] = useState(defaultBranch);
  const [branches, setBranches] = useState<ReactElement[]>([]);

  const handleBranchChange = useCallback(
    (newBranch: number) => {
      setCurrentBranch(newBranch);
      onBranchChange?.(newBranch);
    },
    [onBranchChange],
  );

  const goToPrevious = useCallback(() => {
    const newBranch = currentBranch > 0 ? currentBranch - 1 : branches.length - 1;
    handleBranchChange(newBranch);
  }, [currentBranch, branches.length, handleBranchChange]);

  const goToNext = useCallback(() => {
    const newBranch = currentBranch < branches.length - 1 ? currentBranch + 1 : 0;
    handleBranchChange(newBranch);
  }, [currentBranch, branches.length, handleBranchChange]);

  const contextValue = useMemo<MessageBranchContextType>(
    () => ({
      branches,
      currentBranch,
      goToNext,
      goToPrevious,
      setBranches,
      totalBranches: branches.length,
    }),
    [branches, currentBranch, goToNext, goToPrevious],
  );

  return (
    <MessageBranchContext.Provider value={contextValue}>
      <div className={cn("grid w-full gap-2 [&>div]:pb-0", className)} {...props} />
    </MessageBranchContext.Provider>
  );
};

export type MessageBranchContentProps = HTMLAttributes<HTMLDivElement>;

export const MessageBranchContent = ({ children, ...props }: MessageBranchContentProps) => {
  const { currentBranch, setBranches, branches } = useMessageBranch();
  const childrenArray = useMemo(
    () => (Array.isArray(children) ? children : [children]),
    [children],
  );

  // Use useEffect to update branches when they change
  useEffect(() => {
    if (branches.length !== childrenArray.length) {
      setBranches(childrenArray);
    }
  }, [childrenArray, branches, setBranches]);

  return childrenArray.map((branch, index) => (
    <div
      className={cn(
        "grid gap-2 overflow-hidden [&>div]:pb-0",
        index === currentBranch ? "block" : "hidden",
      )}
      key={branch.key}
      {...props}
    >
      {branch}
    </div>
  ));
};

export type MessageBranchSelectorProps = ComponentProps<typeof ButtonGroup>;

export const MessageBranchSelector = ({ className, ...props }: MessageBranchSelectorProps) => {
  const { totalBranches } = useMessageBranch();

  // Don't render if there's only one branch
  if (totalBranches <= 1) {
    return null;
  }

  return (
    <ButtonGroup
      className={cn(
        "[&>*:not(:first-child)]:rounded-l-md [&>*:not(:last-child)]:rounded-r-md",
        className,
      )}
      orientation="horizontal"
      {...props}
    />
  );
};

export type MessageBranchPreviousProps = ComponentProps<typeof Button>;

export const MessageBranchPrevious = ({ children, ...props }: MessageBranchPreviousProps) => {
  const { goToPrevious, totalBranches } = useMessageBranch();

  return (
    <Button
      aria-label="Previous branch"
      disabled={totalBranches <= 1}
      onClick={goToPrevious}
      size="icon-sm"
      type="button"
      variant="ghost"
      {...props}
    >
      {children ?? <ChevronLeftIcon size={14} />}
    </Button>
  );
};

export type MessageBranchNextProps = ComponentProps<typeof Button>;

export const MessageBranchNext = ({ children, ...props }: MessageBranchNextProps) => {
  const { goToNext, totalBranches } = useMessageBranch();

  return (
    <Button
      aria-label="Next branch"
      disabled={totalBranches <= 1}
      onClick={goToNext}
      size="icon-sm"
      type="button"
      variant="ghost"
      {...props}
    >
      {children ?? <ChevronRightIcon size={14} />}
    </Button>
  );
};

export type MessageBranchPageProps = HTMLAttributes<HTMLSpanElement>;

export const MessageBranchPage = ({ className, ...props }: MessageBranchPageProps) => {
  const { currentBranch, totalBranches } = useMessageBranch();

  return (
    <ButtonGroupText
      className={cn("border-none bg-transparent text-muted-foreground shadow-none", className)}
      {...props}
    >
      {currentBranch + 1} of {totalBranches}
    </ButtonGroupText>
  );
};

const TaskMarkerContext = createContext<number | null>(null);

export type MessageResponseProps = {
  /** Document-wide references for a virtualized preview. Chunk text keeps its source offsets. */
  linkDefinitions?: MarkdownLinkDefinitions;
  onTaskChecked?: (offset: number, checked: boolean) => void;
  /** The official response mode uses a fixed line wrap and does not override the user's stored code preview settings. */
  forceCodeWrap?: boolean;
  className?: string;
  children?: ReactNode;
  dir?: "auto" | "ltr" | "rtl";
  streaming?: boolean;
  streamingAnimationKey?: string;
  workspacePath?: string;
  workspaceHomePath?: string;
  /** Local images must be inside the workspace (default); off only for a file the user opened. */
  confineImagesToWorkspace?: boolean;
  /** Opened file's directory: relative image/file links resolve from it. Preview pane only. */
  sourceDirectoryPath?: string;
  /** Load remote images without a click. Preview pane only; conversations leave it off. */
  loadRemoteImagesByDefault?: boolean;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  sessionId?: string;
  readAttachment?: (params: {
    sessionId: string;
    ref: string;
  }) => Promise<{ bytes: Uint8Array; mediaType: string } | { url: string; mediaType: string }>;
  /**
   * Theme (store closure: decides the light/dark theme of code block syntax highlighting.
   * Supplied by the caller from the parent; defaults to "system" to follow the operating system, which removes the legacy call site.
   */
  theme?: Theme;
  /**
   * Preview code settings (store closure); supplied by the caller, the reference must stay stable.
   * Defaults to DEFAULT_CODE_PREVIEW_SETTINGS.
   */
  codePreviewSettings?: CodePreviewSettings;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  onOpenExternalUrl?: (url: string) => void;
  /** Only for assistant messages: renders orvlet-file-citation items as existing file links. */
  renderOrvletFileCitations?: boolean;
};

export interface MessageFileLinkTarget {
  path: string;
  label: string;
  /** 1-based line and column from a `path:line[:column]` or `#L<line>` link. */
  line?: number;
  lineRanges?: readonly MarkdownFileLinkLineRange[];
  column?: number;
  /** Only used to display directory hints that clearly end with a slash; it must be re-checked before opening in a third-party application state. */
  pathKind?: NonNullable<OpenInEditorOptions["pathKind"]>;
  relativePath?: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
}

// @streamdown/math does not parse inline `$...$` formulas, which leads client messages to use `$$...$$`
// so `$c(\mathbf{r})$` can be rendered as-is; chat messages need compatibility with common Markdown/LaTeX and output.
const messageMathPlugin = createMathPlugin({ singleDollarTextMath: true });

function disableSingleTilde(plugin: Pluggable): Pluggable {
  if (!Array.isArray(plugin)) {
    return typeof plugin === "function" ? [plugin, { singleTilde: false }] : plugin;
  }

  const [attacher, existingOptions] = plugin;
  return [
    attacher,
    {
      ...(typeof existingOptions === "object" && existingOptions !== null ? existingOptions : {}),
      singleTilde: false,
    },
  ];
}

const messageCjkPlugin = cjk;
const streamdownPlugins = { cjk: messageCjkPlugin, code, math: messageMathPlugin, mermaid };
// Row 3149: with Render math off the formulas stay as plain text.
const streamdownPluginsWithoutMath = { cjk: messageCjkPlugin, code, mermaid };
installKatexCopyHandler();
const messageLinkSafety = { enabled: false } as const;
// `items-center` makes inline-flex use the browser-synthesized baseline; a fixed top would also drift with platform fonts.
// Switched to a text baseline to provide a true baseline; the icon is only tied to its own line box, so desktop and mobile web share the same layout.
const messageFileLinkClassName =
  "inline-flex max-w-full items-baseline gap-1 align-baseline text-icon-blue text-ui-base no-underline decoration-dotted underline-offset-4 hover:underline";
const languageClassNamePattern = /(?:^|\s)language-([^\s]+)/;
const fileUrlProtocolPattern = /^file:\/\//i;
const windowsDriveAbsolutePathPattern = /^[a-zA-Z]:[\\/]/;
const knownExtensionlessFileNames = new Set([
  "dockerfile",
  "gemfile",
  "license",
  "makefile",
  "readme",
]);
const markdownFencePattern = /^(?: {0,3})(`{3,}|~{3,})/;
const likelyMathSyntaxPattern = /[\\{}^_=+\-*/<>|()[\]∇∂∫∑√∞≈≠≤≥±×÷πΠα-ωΑ-Ω]/u;
const texCommandPattern = /\\[A-Za-z]+/;
const simpleMathIdentifierPattern = /^(?:[A-Za-z]|[a-z][A-Za-z0-9]{1,2}|\d+(?:\.\d+)?)$/;
const compactCurrencyRangePrefixPattern = /^(?:\d[\d,]*(?:\.\d+)?|\.\d+)[+\-*/]$/;
const compactCurrencyAmountStartPattern = /^(?:\d|\.\d)/;

type MarkdownCodeProps = ComponentProps<"code"> & {
  node?: unknown;
  "data-block"?: unknown;
};
type MarkdownHeadingProps = ComponentProps<"h1"> & {
  node?: unknown;
};
type MarkdownStrongProps = ComponentProps<"strong"> & {
  node?: unknown;
};
type MessageStreamdownMode = "static" | "streaming";
type HastElementNode = {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastElementNode[];
};
type MessageResponseBoundaryScope = {
  markdownLength: number;
  mode: MessageStreamdownMode;
  renderStreaming: boolean;
};

interface MessageResponseMarkdownBoundaryProps {
  children: ReactNode;
  className?: string;
  fallbackText: string;
  resetKey: string;
  scope: MessageResponseBoundaryScope;
}

interface MessageResponseMarkdownBoundaryState {
  error: Error | null;
}

function hashMarkdownCacheKey(markdown: string): string {
  let hash = 2166136261;
  for (let index = 0; index < markdown.length; index += 1) {
    hash ^= markdown.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }

  return `${markdown.length}:${hash >>> 0}`;
}

function normalizeMarkdownRenderError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error(typeof error === "string" ? error : "Unknown markdown render error");
}

function getMarkdownFence(line: string): { marker: string; length: number } | null {
  const match = markdownFencePattern.exec(line);

  if (!match) {
    return null;
  }

  const sequence = match[1] ?? "";
  return {
    marker: sequence[0] ?? "",
    length: sequence.length,
  };
}

function isEscapedMarkdownCharacter(text: string, index: number): boolean {
  let slashCount = 0;

  for (let cursor = index - 1; cursor >= 0 && text[cursor] === "\\"; cursor--) {
    slashCount++;
  }

  return slashCount % 2 === 1;
}

function isSingleDollarDelimiter(text: string, index: number): boolean {
  return (
    text[index] === "$" &&
    text[index - 1] !== "$" &&
    text[index + 1] !== "$" &&
    !isEscapedMarkdownCharacter(text, index)
  );
}

function findClosingSingleDollarDelimiter(text: string, startIndex: number): number {
  for (let index = startIndex; index < text.length; index++) {
    if (isSingleDollarDelimiter(text, index)) {
      return index;
    }
  }

  return -1;
}

function isLikelySingleDollarMath(content: string): boolean {
  if (!content || content !== content.trim() || /[\r\n]/.test(content)) {
    return false;
  }

  if (texCommandPattern.test(content) || likelyMathSyntaxPattern.test(content)) {
    return true;
  }

  if (!/\s/.test(content) && simpleMathIdentifierPattern.test(content)) {
    return true;
  }

  return false;
}

function isLikelyCompactCurrencyRangeText(
  text: string,
  closingIndex: number,
  content: string,
): boolean {
  if (!compactCurrencyRangePrefixPattern.test(content)) {
    return false;
  }

  return compactCurrencyAmountStartPattern.test(text.slice(closingIndex + 1));
}

function normalizeSingleDollarMathInText(text: string): string {
  if (!text.includes("$")) {
    return text;
  }

  let output = "";

  for (let index = 0; index < text.length; index++) {
    if (!isSingleDollarDelimiter(text, index)) {
      output += text[index];
      continue;
    }

    const closingIndex = findClosingSingleDollarDelimiter(text, index + 1);

    if (closingIndex === -1) {
      output += text[index];
      continue;
    }

    const content = text.slice(index + 1, closingIndex);

    if (isLikelyCompactCurrencyRangeText(text, closingIndex, content)) {
      // `$5-$10` The second of this price range `$` It will be mistaken as a formule closed.
      // Only the present `$`, Let the whole section continue to render according to the ordinary text and keep the dollar symbol.
      output += "\\$";
      continue;
    }

    if (isLikelySingleDollarMath(content)) {
      output += text.slice(index, closingIndex + 1);
      index = closingIndex;
      continue;
    }

    // enable singleDollarTextMath after that,`$5 ... $10` / `$HOME ... $PATH`
    // This type of ordinary text will be erroneously defined as a formula `$`, Let the following `$` Continue to scan the original text.
    output += "\\$";
  }

  return output;
}

function normalizeSingleDollarMathOutsideInlineCode(line: string): string {
  let output = "";
  let cursor = 0;

  while (cursor < line.length) {
    const codeStart = line.indexOf("`", cursor);

    if (codeStart === -1) {
      output += normalizeSingleDollarMathInText(line.slice(cursor));
      break;
    }

    output += normalizeSingleDollarMathInText(line.slice(cursor, codeStart));

    let codeFenceEnd = codeStart + 1;
    while (line[codeFenceEnd] === "`") {
      codeFenceEnd++;
    }

    const codeMarker = line.slice(codeStart, codeFenceEnd);
    const codeEnd = line.indexOf(codeMarker, codeFenceEnd);

    if (codeEnd === -1) {
      output += normalizeSingleDollarMathInText(line.slice(codeStart));
      break;
    }

    output += line.slice(codeStart, codeEnd + codeMarker.length);
    cursor = codeEnd + codeMarker.length;
  }

  return output;
}

function normalizeMessageSingleDollarMath(markdown: string): string {
  if (!markdown.includes("$")) {
    return markdown;
  }

  let output = "";
  let cursor = 0;
  let activeFence: { marker: string; length: number } | null = null;

  while (cursor < markdown.length) {
    const newlineIndex = markdown.indexOf("\n", cursor);
    const lineEnd = newlineIndex === -1 ? markdown.length : newlineIndex;
    const line = markdown.slice(cursor, lineEnd);
    const newline = newlineIndex === -1 ? "" : "\n";
    const fence = getMarkdownFence(line);

    if (activeFence) {
      output += line + newline;

      if (fence && fence.marker === activeFence.marker && fence.length >= activeFence.length) {
        activeFence = null;
      }
    } else {
      output += normalizeSingleDollarMathOutsideInlineCode(line) + newline;

      if (fence) {
        activeFence = fence;
      }
    }

    cursor = lineEnd + newline.length;
  }

  return output;
}

export function resolveMessageStreamdownMode(renderStreaming: boolean): MessageStreamdownMode {
  // There is a user life in the production package React #185, The stack falls MessageResponse -> Streamdown.
  // Before completion, the message will also go for the cache streaming mode, Streamdown within block state
  // In some history markdown It will be repeatedly synchronized. now only real-flow output enters streaming,
  // History/Complete the content fixed static, Avoid participating again in the update cycle when re-loaded.
  return renderStreaming ? "streaming" : "static";
}

class MessageResponseMarkdownBoundary extends Component<
  MessageResponseMarkdownBoundaryProps,
  MessageResponseMarkdownBoundaryState
> {
  state: MessageResponseMarkdownBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): MessageResponseMarkdownBoundaryState {
    return { error: normalizeMarkdownRenderError(error) };
  }

  override componentDidCatch(error: unknown, errorInfo: ErrorInfo) {
    const normalizedError = normalizeMarkdownRenderError(error);
    logger.warn("[MessageResponse] markdown rendering failed, has been lowered to pure text", {
      errorName: normalizedError.name,
      errorMessage: normalizedError.message,
      componentStack: errorInfo.componentStack,
      markdownLength: this.props.scope.markdownLength,
      mode: this.props.scope.mode,
      renderStreaming: this.props.scope.renderStreaming,
    });
  }

  override componentDidUpdate(previousProps: MessageResponseMarkdownBoundaryProps) {
    if (this.state.error && previousProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  override render() {
    if (this.state.error) {
      return (
        <div className={this.props.className}>
          {/* The Single markdown Rendering unusual times down to pure text, avoiding the errors to continue to float to the boundaries of the meeting area.*/}
          {this.props.fallbackText}
        </div>
      );
    }

    return this.props.children;
  }
}

function formatMarkdownFileLinkTargetHref(href: string): string {
  const parsedTarget = parseMarkdownFileLinkTarget(href);
  // Windows The record `C:` will be rehype-harden When Unknown URI scheme,
  // In custom file link renderer Replace directly before running `[blocked]`. temporary supplementation `/C:/...`
  // Make the safety level normal path to release; resolveMarkdownFileLink will be Windows Host The equivalent is recovered.
  const path = windowsDriveAbsolutePathPattern.test(parsedTarget.path)
    ? `/${parsedTarget.path.replaceAll("\\", "/")}`
    : fileUrlProtocolPattern.test(href)
      ? parsedTarget.path
      : parsedTarget.path.startsWith("./") ||
          parsedTarget.path.startsWith("/") ||
          parsedTarget.path.startsWith("#") ||
          parsedTarget.path.startsWith("../") ||
          /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(parsedTarget.path)
        ? parsedTarget.path
        : `./${parsedTarget.path}`;
  const { lineNumber, columnNumber, lineRanges } = parsedTarget;
  if (lineNumber === null) return path;
  if (columnNumber !== null && Number.isSafeInteger(columnNumber) && columnNumber > 0) {
    const end = lineRanges[0]?.endLine;
    return end && end !== lineNumber
      ? `${path}#L${lineNumber}C${columnNumber}-L${end}`
      : `${path}:${lineNumber}:${columnNumber}`;
  }
  const spans = lineRanges.map(({ startLine, endLine }) => startLine === endLine ? startLine : `${startLine}-${endLine}`);
  return `${path}:${spans.join(",")}`;
}

function shouldRewriteMarkdownFileLinkHref(href: string): boolean {
  if (resolveMarkdownFileLink(undefined, href)) {
    return true;
  }

  const parsedTarget = parseMarkdownFileLinkTarget(href);
  return (
    Boolean(parsedTarget.path) &&
    !parsedTarget.path.startsWith("/") &&
    !parsedTarget.path.startsWith("#") &&
    !parsedTarget.path.startsWith("../") &&
    !/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(parsedTarget.path) &&
    // The road to cross the border first rehype rewrite/harden, `..` may be URL After the loss,
    // The click layer cannot restore the original escape intention; it must be re-written before re-writing the relative pathway dictionary border test.
    normalizeWorkspaceRelativeFilePath(parsedTarget.path) !== null &&
    // `[README.md](README.md)` Such a naked file name link will not be previously harden before the rewrite,
    // Streamdown It will render it as an unsafe link `[blocked]`. The naked path with the extension is based on workspace file processing
    // Preliminary arrangement `./README.md`, Open logical analysis to the unified file link.
    (parsedTarget.path.includes("/") ||
      parsedTarget.path.includes("\\") ||
      hasFileExtension(getPathLeaf(parsedTarget.path)))
  );
}

function rewriteLocalFileMarkdownTargetsRehypePlugin() {
  return (tree: HastElementNode) => {
    const visitNode = (node: HastElementNode) => {
      const targetProperty = node.tagName === "a" ? "href" : node.tagName === "img" ? "src" : null;
      // task:// and knowledge:// (specs/internal-references.md) pass the sanitizer as a fragment.
      const internalHref =
        node.type === "element" && node.tagName === "a" && typeof node.properties?.href === "string"
          ? encodeInternalReferenceHref(node.properties.href)
          : null;
      if (internalHref && node.properties) {
        node.properties.href = internalHref;
      } else if (
        node.type === "element" &&
        targetProperty &&
        typeof node.properties?.[targetProperty] === "string" &&
        shouldRewriteMarkdownFileLinkHref(node.properties[targetProperty])
      ) {
        // markdown The image and the link will pass first rehype-harden.`file://` It will be hardly stopped by the security layer
        // The naked file name will be considered unknown URL; here is harden Previous Unified Cost Route/The relative path.
        node.properties[targetProperty] = formatMarkdownFileLinkTargetHref(
          node.properties[targetProperty],
        );
      }

      node.children?.forEach(visitNode);
    };

    visitNode(tree);
  };
}

const chatRehypeBase: PluggableList = [
  rewriteLocalFileMarkdownTargetsRehypePlugin,
  ...Object.values(defaultRehypePlugins),
  // GitHub alert callouts ([!NOTE] and friends), after the sanitizer so the marker attribute survives.
  githubAlertRehypePlugin,
];
const messageRehypePlugins: PluggableList = [...chatRehypeBase, chatStaticProsePlugin];
const unroutedChatPlugins: PluggableList = [
  ...chatRehypeBase,
  [chatStaticProsePlugin, { inertWebLinks: true }],
];

/*
 * Gen-4 zero-layout-shift streaming Markdown reveal (`specs/streaming-window-step.md`, row 3316).
 * Core invariant: never maintain a second delayed text buffer. All arrived text mounts into the
 * DOM immediately on frame 1 so virtual-scroll height measurement and bottom anchoring stay stable;
 * only opacity (and list marker color) transition via CSS `@starting-style` + `transition-delay`.
 */

/** Skip fenced code blocks, SVG, math, tables, and links; inline `code` fades as a single unit. */
const REVEAL_SKIP_TAGS = new Set(["pre", "svg", "math", "table", "a"]);
/** Maximum stagger interval between consecutive newly arrived units during slow streams. */
export const REVEAL_MAX_INTERVAL_MS = 40;
/** Hard lag ceiling: every newly arrived unit starts fading in within 250ms of arrival. */
export const REVEAL_MAX_LAG_MS = 250;
/** Minimum target lag buffer so bursts from fast models spread across frames instead of popping at once. */
export const REVEAL_MIN_LAG_MS = 80;
/** Target lag scales with arrival rate to buffer roughly this many units, or 1.5x batch gap. */
const REVEAL_LAG_UNITS = 6;
const REVEAL_LAG_GAP_FACTOR = 1.5;
/** Minimum spread per batch even when the reveal queue is saturated near the lag ceiling. */
const REVEAL_MIN_SPREAD_MS = 15;
/** Inter-batch gaps longer than this are treated as pauses and do not distort the arrival rate EWMA. */
const REVEAL_PAUSE_MS = 300;
const REVEAL_RATE_ALPHA = 0.3;
/** Floor inter-batch gap used for instantaneous arrival rate to avoid divide-by-zero spikes. */
const REVEAL_MIN_GAP_MS = 10;
/** Assumed first-batch arrival window before an arrival-rate sample is established. */
const REVEAL_FIRST_WINDOW_MS = 30;
/** Message-level delta ceiling: larger jumps indicate mount/backfill/session-switch and settle immediately. */
export const REVEAL_MAX_DELTA_CHARS = 600;
/** Hard cap on active per-block reveal `<span>` nodes so huge single-paragraph dumps stay bounded. */
export const REVEAL_MAX_BLOCK_SPANS = 240;
/** Quantized flush step when compacting older settled spans back into plain text (preserves frontier keys). */
const REVEAL_FLUSH_CHUNK_UNITS = 64;
/** Bounded history of recently committed block strings so earlier blocks in long replies never re-animate. */
const REVEAL_COMMITTED_BLOCK_CAP = 256;
/** Tail slack allowed when a block's trailing whitespace or incomplete Markdown closure shifts. */
const REVEAL_TAIL_SLACK_CHARS = 8;
/** Any word/digit inside the diverged tail indicates a distinct block rather than a trailing revision. */
const REVEAL_WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const REVEAL_FALLBACK_WORD_RE = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;
const REVEAL_CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

let cachedWordSegmenter: { ctor: typeof Intl.Segmenter; instance: Intl.Segmenter } | null = null;

function getWordSegmenter(): Intl.Segmenter | null {
  if (typeof Intl === "undefined" || typeof Intl.Segmenter !== "function") {
    return null;
  }
  if (cachedWordSegmenter?.ctor === Intl.Segmenter) {
    return cachedWordSegmenter.instance;
  }
  try {
    const instance = new Intl.Segmenter(undefined, { granularity: "word" });
    cachedWordSegmenter = { ctor: Intl.Segmenter, instance };
    return instance;
  } catch {
    return null;
  }
}

/**
 * Segments text into reveal units: Latin text by word (via a module-cached `Intl.Segmenter`) and
 * CJK runs (`Han`, `Hiragana`, `Katakana`) by individual codepoint so characters reveal smoothly.
 */
export function segmentRevealUnits(text: string): string[] {
  const segmenter = getWordSegmenter();
  const words = segmenter
    ? Array.from(segmenter.segment(text), ({ segment }) => segment)
    : (text.match(REVEAL_FALLBACK_WORD_RE) ?? [text]);
  const units: string[] = [];
  for (const word of words) {
    if (REVEAL_CJK_RE.test(word)) units.push(...Array.from(word));
    else units.push(word);
  }
  return units;
}

export type RevealPlan = {
  /** Timestamp when this batch arrived (`performance.now()` timeline). */
  now: number;
  start: number;
  interval: number;
  end: number;
  count: number;
};

export type StreamingRevealState = {
  /** Recently committed rendered block strings; read-only during render. */
  committed: string[];
  /** Block texts recorded during the current render pass, committed in `useEffect`. */
  pending: string[];
  /** Reveal clock: start time of the last scheduled unit on the `performance.now()` timeline. */
  clock: number;
  /** EWMA of unit arrival rate (units / ms); undefined until the second continuous batch. */
  rate: number | undefined;
  /** EWMA of inter-batch arrival gap (ms). */
  gap: number | undefined;
  /** Arrival timestamp of the previous committed batch. */
  arrival: number;
  /** Schedules staged during render, keyed by rendered block text; merged into `clock` on commit. */
  pendingSchedules: Map<string, RevealPlan>;
  /** Whether the current frame is a pure append live delta within `REVEAL_MAX_DELTA_CHARS`. */
  incremental: boolean;
};

export function createStreamingRevealState(): StreamingRevealState {
  return {
    committed: [],
    pending: [],
    clock: Number.NEGATIVE_INFINITY,
    rate: undefined,
    gap: undefined,
    arrival: Number.NEGATIVE_INFINITY,
    pendingSchedules: new Map(),
    incremental: false,
  };
}

/** Resets transient and committed reveal tracking when a message identity resets or settles. */
export function resetStreamingRevealState(state: StreamingRevealState): void {
  state.committed = [];
  state.pending = [];
  state.clock = Number.NEGATIVE_INFINITY;
  state.rate = undefined;
  state.gap = undefined;
  state.arrival = Number.NEGATIVE_INFINITY;
  state.pendingSchedules.clear();
  state.incremental = false;
}

/** Non-prefix updates (backfill, session switch, rewrite) must settle immediately without replaying text. */
export function isIncrementalRevealSource(previous: string, next: string): boolean {
  return (
    next.length > previous.length &&
    next.length - previous.length <= REVEAL_MAX_DELTA_CHARS &&
    next.startsWith(previous)
  );
}

function commonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left.charCodeAt(index) === right.charCodeAt(index)) index += 1;
  return index;
}

/**
 * Returns the already-revealed prefix length when `entry` is an earlier version of `text`, or `0`
 * otherwise. Allows up to `REVEAL_TAIL_SLACK_CHARS` of trailing non-word characters (whitespace or
 * incomplete-Markdown punctuation closures) while rejecting short unrelated blocks that share a prefix.
 */
export function revealPredecessorLength(text: string, entry: string): number {
  const prefix = commonPrefixLength(text, entry);
  if (prefix === 0) return 0;
  const tail = entry.slice(prefix);
  return tail.length <= REVEAL_TAIL_SLACK_CHARS && !REVEAL_WORD_CHAR_RE.test(tail) ? prefix : 0;
}

function resolveRevealedLength(blockText: string, committed: readonly string[]): number {
  let revealed = 0;
  for (const entry of committed) {
    revealed = Math.max(revealed, revealPredecessorLength(blockText, entry));
  }
  return revealed;
}

/**
 * Commits render-staged reveal schedules and block text progress after React commits `MessageResponse`.
 * StrictMode double renders and aborted transitions read the same committed snapshot until commit.
 */
export function commitStreamingReveal(state: StreamingRevealState): void {
  if (state.pendingSchedules.size > 0) {
    let count = 0;
    let arrival = Number.NEGATIVE_INFINITY;
    for (const planned of state.pendingSchedules.values()) {
      state.clock = Math.max(state.clock, planned.end);
      count += planned.count;
      arrival = Math.max(arrival, planned.now);
    }
    state.pendingSchedules.clear();
    // Update EWMA only across continuous output so pauses do not collapse the estimated rate.
    const gap = arrival - state.arrival;
    if (gap <= REVEAL_PAUSE_MS) {
      const instant = count / Math.max(gap, REVEAL_MIN_GAP_MS);
      state.rate =
        state.rate === undefined
          ? instant
          : state.rate + (instant - state.rate) * REVEAL_RATE_ALPHA;
      state.gap = state.gap === undefined ? gap : state.gap + (gap - state.gap) * REVEAL_RATE_ALPHA;
    }
    state.arrival = arrival;
  }
  if (state.pending.length === 0) return;
  let committed = state.committed;
  for (const text of state.pending) {
    if (text.length === 0) continue;
    committed = committed.filter((entry) => revealPredecessorLength(text, entry) === 0);
    committed.push(text);
  }
  state.committed = committed.slice(-REVEAL_COMMITTED_BLOCK_CAP);
  state.pending = [];
}

type RevealSlot =
  | { kind: "text"; parent: HastElementNode; index: number; start: number; units: string[] }
  | { kind: "element"; node: HastElementNode; start: number }
  | { kind: "marker"; node: HastElementNode; start: number };

/** Appends reveal attributes to an existing HAST element without overwriting prior inline styles. */
function mergeRevealProperties(node: HastElementNode, extra: Record<string, string>) {
  const existingStyle = node.properties?.style;
  node.properties = {
    ...node.properties,
    ...extra,
    ...(typeof existingStyle === "string" && existingStyle && extra.style
      ? { style: `${existingStyle};${extra.style}` }
      : {}),
  };
}

function collectHastText(node: HastElementNode): string {
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(collectHastText).join("");
}

function isMathCodeElement(node: HastElementNode): boolean {
  const className = node.properties?.className;
  return (
    Array.isArray(className) &&
    className.some((name) => name === "language-math" || name === "math-inline")
  );
}

function isRenderedMathElement(node: HastElementNode): boolean {
  return typeof node.properties?.["data-orvlet-mathml"] === "string";
}

export type RevealSchedule = { now: number; start: number; interval: number };

function clampRevealMs(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Computes the reveal start timestamp and per-unit stagger interval for newly arrived units,
 * continuing seamlessly from `state.clock` while capping maximum lag at `REVEAL_MAX_LAG_MS` (250ms).
 * Fade duration stays fixed in CSS (`--orvlet-reveal-duration`); only `transition-delay` is scheduled.
 */
export function planRevealSchedule(
  state: StreamingRevealState,
  blockText: string,
  count: number,
  now: number = performance.now(),
): RevealSchedule {
  // Reuse the pending plan if React re-renders the same block before commit so delays never double.
  const planned = state.pendingSchedules.get(blockText);
  if (planned) return { now, start: planned.start, interval: planned.interval };
  // Drop interrupted prefix renders of the same block and chain after distinct earlier blocks.
  let clock = state.clock;
  for (const [key, entry] of state.pendingSchedules) {
    if (blockText.startsWith(key)) state.pendingSchedules.delete(key);
    else clock = Math.max(clock, entry.end);
  }
  const perUnit = state.rate !== undefined ? 1 / state.rate : REVEAL_FIRST_WINDOW_MS / count;
  const lag = clampRevealMs(
    Math.max(REVEAL_LAG_UNITS * perUnit, REVEAL_LAG_GAP_FACTOR * (state.gap ?? 0)),
    REVEAL_MIN_LAG_MS,
    REVEAL_MAX_LAG_MS,
  );
  const tail = Math.max(clock, now);
  const ceiling = Math.max(0, now + REVEAL_MAX_LAG_MS - tail);
  const available = Math.min(ceiling, Math.max(now + lag - tail, REVEAL_MIN_SPREAD_MS));
  const interval = Math.min(REVEAL_MAX_INTERVAL_MS, available / count);
  const start = Math.max(now, clock + interval);
  state.pendingSchedules.set(blockText, {
    now,
    start,
    interval,
    end: start + (count - 1) * interval,
    count,
  });
  return { now, start, interval };
}

/**
 * Each streaming message gets a uniquely named rehype plugin function so Streamdown's module-level
 * unified processor LRU cache (keyed by plugin `function.name`) never aliases reveal state across
 * different messages or sessions.
 */
let streamingRevealPluginSeq = 0;

function applyRevealToBlockTree(blockTree: HastElementNode, state: StreamingRevealState): void {
  const slots: RevealSlot[] = [];
  const blockTexts: string[] = [];
  let offset = 0;

  const walk = (node: HastElementNode, skip: boolean) => {
    const children = node.children;
    if (!children) return;
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index];
      if (child === undefined) continue;
      if (child.type === "text") {
        const value = child.value ?? "";
        if (value.length === 0) continue;
        if (!skip) {
          slots.push({
            kind: "text",
            parent: node,
            index,
            start: offset,
            units: segmentRevealUnits(value),
          });
        }
        // Skipped text still contributes to block offset so prefix matching stays aligned.
        blockTexts.push(value);
        offset += value.length;
        continue;
      }
      const tagName = child.tagName;
      const childSkip =
        skip ||
        (tagName !== undefined && REVEAL_SKIP_TAGS.has(tagName)) ||
        isRenderedMathElement(child);
      // List bullets/numbers live in `li::marker` rather than text nodes; schedule the marker
      // right before the list item's first word and animate its color via CSS `@starting-style`.
      if (!childSkip && tagName === "li") {
        slots.push({ kind: "marker", node: child, start: offset });
      }
      // Fenced code blocks (`pre > code`) are already skipped by `pre`; inline `code` fades as
      // one atomic unit, while inline math (`code.math-inline`) is replaced downstream by MathML/KaTeX.
      if (!childSkip && tagName === "code") {
        const text = collectHastText(child);
        if (text.length === 0) continue;
        if (!isMathCodeElement(child)) {
          slots.push({ kind: "element", node: child, start: offset });
        }
        blockTexts.push(text);
        offset += text.length;
        continue;
      }
      walk(child, childSkip);
    }
  };
  walk(blockTree, false);

  const blockText = blockTexts.join("");
  // Always record pending block text so the next frame does not treat settled text as new.
  state.pending.push(blockText);
  if (slots.length === 0) return;
  const revealed = state.incremental
    ? resolveRevealedLength(blockText, state.committed)
    : Number.POSITIVE_INFINITY;

  // Bound active per-block reveal spans on large single-paragraph dumps by flushing older
  // prefix units back to coalesced plain text in quantized 64-unit steps so sibling keys at
  // the active streaming frontier remain stable while DOM node count stays <= REVEAL_MAX_BLOCK_SPANS.
  let totalTextUnits = 0;
  for (const slot of slots) {
    if (slot.kind !== "text") continue;
    for (const unit of slot.units) {
      if (unit.trim().length > 0) totalTextUnits += 1;
    }
  }
  const plainPrefixUnits =
    totalTextUnits <= REVEAL_MAX_BLOCK_SPANS
      ? 0
      : Math.min(
          totalTextUnits,
          Math.ceil((totalTextUnits - REVEAL_MAX_BLOCK_SPANS) / REVEAL_FLUSH_CHUNK_UNITS) *
            REVEAL_FLUSH_CHUNK_UNITS,
        );

  let fresh = 0;
  let countOrdinal = 0;
  for (const slot of slots) {
    if (slot.kind !== "text") {
      if (slot.start >= revealed) fresh += 1;
      continue;
    }
    let cursor = slot.start;
    for (const unit of slot.units) {
      if (unit.trim().length > 0) {
        if (countOrdinal >= plainPrefixUnits && cursor >= revealed) fresh += 1;
        countOrdinal += 1;
      }
      cursor += unit.length;
    }
  }
  const schedule = fresh > 0 ? planRevealSchedule(state, blockText, fresh) : undefined;
  let revealIndex = 0;
  const nextRevealDelay = () => {
    const delay = schedule ? schedule.start + revealIndex * schedule.interval - schedule.now : 0;
    revealIndex += 1;
    return `${delay.toFixed(1)}ms`;
  };
  const nextRevealProperties = () => ({
    "data-orvlet-reveal": "new",
    style: `--orvlet-reveal-delay:${nextRevealDelay()}`,
  });

  const pushPlainText = (out: HastElementNode[], value: string) => {
    const previous = out.at(-1);
    if (previous?.type === "text") {
      previous.value = `${previous.value ?? ""}${value}`;
    } else {
      out.push({ type: "text", value });
    }
  };

  // Wrap active non-whitespace units in positional `span`s during streaming so sibling keys
  // stay aligned across incremental appends; older units past the cap coalesce to plain text.
  const replacements = new Map<HastElementNode, Map<number, HastElementNode[]>>();
  let emitOrdinal = 0;
  for (const slot of slots) {
    if (slot.kind === "marker") {
      mergeRevealProperties(
        slot.node,
        slot.start >= revealed
          ? {
              "data-orvlet-reveal-marker": "new",
              style: `--orvlet-reveal-marker-delay:${nextRevealDelay()}`,
            }
          : { "data-orvlet-reveal-marker": "settled" },
      );
      continue;
    }
    if (slot.kind === "element") {
      mergeRevealProperties(
        slot.node,
        slot.start >= revealed ? nextRevealProperties() : { "data-orvlet-reveal": "settled" },
      );
      continue;
    }
    let cursor = slot.start;
    const out: HastElementNode[] = [];
    const isLastChildOfParent = slot.index === (slot.parent.children?.length ?? 0) - 1;
    for (let unitIndex = 0; unitIndex < slot.units.length; unitIndex += 1) {
      const unit = slot.units[unitIndex]!;
      if (unit.trim().length === 0) {
        // Keep trailing whitespace at the end of a streaming block inside the final reveal
        // span rather than emitting a bare collapsed `#text(" ")` sibling. In Blink, a bare
        // trailing collapsed text node records its `previousRect` at the block origin and
        // reports a synthetic layout shift on every subsequent line once another word arrives.
        const prev =
          isLastChildOfParent && unitIndex === slot.units.length - 1 ? out.at(-1) : undefined;
        const prevText =
          prev?.type === "element" && prev.tagName === "span" ? prev.children?.[0] : undefined;
        if (prevText?.type === "text") {
          prevText.value = `${prevText.value ?? ""}${unit}`;
        } else {
          pushPlainText(out, unit);
        }
      } else {
        if (emitOrdinal < plainPrefixUnits) {
          pushPlainText(out, unit);
        } else {
          out.push({
            type: "element",
            tagName: "span",
            properties:
              cursor >= revealed ? nextRevealProperties() : { "data-orvlet-reveal": "settled" },
            children: [{ type: "text", value: unit }],
          });
        }
        emitOrdinal += 1;
      }
      cursor += unit.length;
    }
    if (out.length === 0) continue;
    let perParent = replacements.get(slot.parent);
    if (!perParent) {
      perParent = new Map();
      replacements.set(slot.parent, perParent);
    }
    perParent.set(slot.index, out);
  }

  for (const [parent, perParent] of replacements) {
    const children = parent.children;
    if (!children) continue;
    const next: HastElementNode[] = [];
    for (let index = 0; index < children.length; index += 1) {
      const replacement = perParent.get(index);
      const child = children[index];
      if (replacement) next.push(...replacement);
      else if (child !== undefined) next.push(child);
    }
    parent.children = next;
  }
}

export function createStreamingRevealPlugin(state: StreamingRevealState) {
  const plugin = function streamingRevealRehypePlugin() {
    return (tree: HastElementNode) => {
      // Process each top-level element block independently so multi-paragraph replies keep
      // independent 240-span budgets and settled earlier blocks never re-animate or lose keys.
      if (
        tree.type === "root" &&
        Array.isArray(tree.children) &&
        tree.children.length > 0 &&
        tree.children.every((child) => child.type === "element")
      ) {
        for (const child of tree.children) {
          applyRevealToBlockTree({ type: "root", children: [child] }, state);
        }
        return;
      }
      applyRevealToBlockTree(tree, state);
    };
  };
  streamingRevealPluginSeq += 1;
  Object.defineProperty(plugin, "name", {
    value: `streamingRevealRehypePlugin$${streamingRevealPluginSeq}`,
  });
  Object.defineProperty(plugin, "cacheable", {
    value: false,
    enumerable: false,
  });
  return plugin;
}

const messageDefaultRemarkPlugins: PluggableList = Object.entries(defaultRemarkPlugins).map(
  ([name, plugin]) => {
    if (name !== "gfm") {
      return plugin;
    }

    // remark-gfm and Streamdown CJK Delete line extension is opened by default singleTilde,
    // The latter will also cover the analysis of the first; the two places must be closed simultaneously, in order to `~text~` by GFM The rules retain the original.
    return disableSingleTilde(plugin);
  },
);

function resolveMessageCodeTheme(
  theme: Theme,
  codePreviewSettings: { lightTheme: BundledTheme; darkTheme: BundledTheme },
): BundledTheme {
  if (theme === "system" && typeof window !== "undefined") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches
      ? codePreviewSettings.darkTheme
      : codePreviewSettings.lightTheme;
  }

  return theme === "dark" || theme === "orvlet-dark" || theme === "dim" || theme === "orvlet-dim"
    ? codePreviewSettings.darkTheme
    : codePreviewSettings.lightTheme;
}

export function buildMessageStreamdownRenderKey(params: {
  attachmentReaderEpoch?: number;
  codeBlockTheme: BundledTheme;
  fontSizePx: number;
  renderOrvletFileCitations?: boolean;
  sessionId?: string;
  workspacePath?: string;
  workspaceHomePath?: string;
  sourceDirectoryPath?: string;
  loadRemoteImagesByDefault?: boolean;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  wrapLongLines: boolean;
}): string {
  // streaming/static Only an analysis pattern, not to be involved React key; Otherwise, the flow state will be removed
  // The whole tree markdown The trees, allow the original text displayed to trigger again into the animation.
  return [
    params.sessionId ?? "",
    params.attachmentReaderEpoch ?? 0,
    params.codeBlockTheme,
    params.fontSizePx,
    params.wrapLongLines ? "wrap" : "scroll",
    params.renderOrvletFileCitations ? "citations" : "plain",
    params.workspacePath ?? "",
    params.workspaceHomePath ?? "",
    params.sourceDirectoryPath ?? "",
    params.loadRemoteImagesByDefault ? "remote-default" : "remote-click",
    params.workspaceIdentity ?? "",
    params.workspaceRemoteSessionId ?? "",
  ].join(":");
}

const attachmentReaderEpochs = new WeakMap<
  NonNullable<MessageResponseProps["readAttachment"]>,
  number
>();
let nextAttachmentReaderEpoch = 1;

function getAttachmentReaderEpoch(readAttachment: MessageResponseProps["readAttachment"]): number {
  if (!readAttachment) return 0;
  const existing = attachmentReaderEpochs.get(readAttachment);
  if (existing !== undefined) return existing;
  const epoch = nextAttachmentReaderEpoch++;
  attachmentReaderEpochs.set(readAttachment, epoch);
  return epoch;
}

function getCodeLanguage(className?: string): string {
  return className?.match(languageClassNamePattern)?.[1] ?? "text";
}

function extractCodeText(children: ReactNode): string {
  if (typeof children === "string" || typeof children === "number") {
    return String(children);
  }

  if (Array.isArray(children)) {
    return children.map(extractCodeText).join("");
  }

  if (isValidElement<{ children?: ReactNode }>(children)) {
    return extractCodeText(children.props.children);
  }

  return "";
}

function extractLinkLabelText(children: ReactNode): string {
  return extractCodeText(children).trim();
}

function hasFileExtension(pathLeaf: string): boolean {
  return /\.[^./\\]+$/.test(pathLeaf);
}

function isExplicitDirectoryMarkdownLink(path: string, href: string): boolean {
  const trimmedHref = href.trim();
  return /[\\/]$/.test(trimmedHref) || /[\\/]$/.test(path);
}

export function buildMessageFileLinkTarget(input: {
  href: string;
  label: string;
  path: string;
  line?: number | null;
  lineRanges?: readonly MarkdownFileLinkLineRange[];
  column?: number | null;
  workspacePath?: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
}): MessageFileLinkTarget {
  // whether the file name with an extension name cannot represent the file system type; env, hosts, config No extension of documents
  // The past will be erroneously judged as a directory. here only retain the visual end with the sliding leaf as an icon indication, the way to open must be again stat.
  const pathKind = isExplicitDirectoryMarkdownLink(input.path, input.href)
    ? ("directory" as const)
    : undefined;
  return {
    path: input.path,
    label: input.label,
    pathKind,
    relativePath: input.workspacePath
      ? getWorkspaceFileRelativePath(input.workspacePath, input.path)
      : input.label,
    workspacePath: input.workspacePath,
    workspaceIdentity: input.workspaceIdentity,
    workspaceRemoteSessionId: input.workspaceRemoteSessionId,
    ...(input.line && input.line > 0 ? { line: input.line } : {}),
    ...(input.lineRanges?.length ? { lineRanges: input.lineRanges } : {}),
    ...(input.line && input.line > 0 && input.column && input.column > 0 ? { column: input.column } : {}),
  };
}

export async function openMessageFileLinkInEditor({
  editorId,
  fileLink,
  openInEditor,
  remoteTarget,
  statFile,
}: {
  editorId: string;
  fileLink: MessageFileLinkTarget;
  openInEditor: (
    editorId: string,
    path: string,
    options: OpenInEditorOptions,
  ) => Promise<{ success: boolean; error?: string }>;
  remoteTarget?: OpenInEditorOptions["remoteTarget"];
  statFile: (params: { path: string }) => Promise<Pick<FileStat, "type">>;
}) {
  // Markdown rendering layer cannot judge the file from the name reliable/This is where the action occurs
  // current workspace scope of file service The real type, stat There is no call to the app when it fails.
  const fileStat = await statFile({ path: fileLink.path });
  return openInEditor(editorId, fileLink.path, {
    pathKind: fileStat.type,
    remoteTarget,
    workspaceIdentity: fileLink.workspaceIdentity,
    ...(fileStat.type === "file" && fileLink.line ? { line: fileLink.line } : {}),
    ...(fileStat.type === "file" && fileLink.line && fileLink.column ? { column: fileLink.column } : {}),
  });
}

type MessageCodeConfig = {
  renderStreaming: boolean;
  fontSizePx: number;
  codeBlockTheme: BundledTheme;
  theme?: Theme;
  wrapLongLines: boolean;
  forceCodeWrap: boolean;
};

const MessageCodeConfigContext = createContext<MessageCodeConfig | null>(null);

// A stable renderer keeps native controls mounted when streaming finishes.
function MessageMarkdownCode({ children, className, node: _node, ...props }: MarkdownCodeProps) {
  const config = useContext(MessageCodeConfigContext);
  if (!("data-block" in props) || !config) {
    return <code className={cn("rounded-md bg-markdown-inline-code/50 px-1 py-0.5 font-mono text-ui-sm", className)} {...props}>{children}</code>;
  }
  const language = getCodeLanguage(className);
  return <CodeBlock className="my-4 border border-border bg-card"
    code={trimCodeFenceTrailingNewlines(extractCodeText(children))}
    enableSyntaxHighlighting={!config.renderStreaming} workerHighlight
    fontSizePx={config.fontSizePx} language={language}
    renderMermaid={!config.renderStreaming} streaming={config.renderStreaming}
    theme={config.codeBlockTheme} appTheme={config.theme} wrapLongLines={config.wrapLongLines}>
    <CodeBlockHeader className="pl-3 pr-2 pt-2" language={language} showWrapButton={!config.forceCodeWrap} />
  </CodeBlock>;
}

function trimCodeFenceTrailingNewlines(codeText: string): string {
  return codeText.replace(/\n+$/, "");
}

interface MessageExternalLinkProps extends ComponentProps<"button"> {
  href: string;
  onOpenExternalUrl: (url: string) => void;
  /** The conversation's workspace, used to resolve a host commit link (specs/review-and-diff.md). */
  workspacePath?: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
}

function MessageExternalLink({
  children,
  className,
  href,
  onClick,
  onOpenExternalUrl,
  workspacePath,
  workspaceIdentity,
  workspaceRemoteSessionId,
  ...props
}: MessageExternalLinkProps) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const openWithRouting = useWebLinkRouting(onOpenExternalUrl);
  const linkEpoch = useRef(0);
  useEffect(() => {
    linkEpoch.current += 1;
    return () => { linkEpoch.current += 1; };
  }, [href, workspacePath, workspaceIdentity, workspaceRemoteSessionId]);
  const handleOpen = useCallback(
    async (options: { forceExternal?: boolean; forceInApp?: boolean; skipCommit?: boolean } = {}) => {
      const epoch = linkEpoch.current;
      // An unmodified primary click on a supported host's commit link may open in the Review pane.
      // Command/Ctrl-click and explicit open actions keep the link's normal behavior.
      let redirectUrl: string | undefined;
      if (!options.skipCommit && !options.forceExternal && !options.forceInApp && workspacePath) {
        const result = await tryOpenReviewCommitLink({
          url: href,
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(workspaceRemoteSessionId ? { workspaceRemoteSessionId } : {}),
        });
        if (linkEpoch.current !== epoch || result.handled) return;
        redirectUrl = result.redirectUrl;
      }
      if (linkEpoch.current !== epoch) return;
      const target = redirectUrl ?? href;
      if (!platform) {
        // The shared/web view has no desktop platform: hand the URL to the caller's handler, so
        // the Markdown keeps working links without a host.
        onOpenExternalUrl(target);
        return;
      }
      // ⌘/Ctrl-click and the context menu choose explicitly; otherwise the link-routing setting
      // decides (specs/browser-use.md, "Opening links from conversations").
      void openWithRouting(target, options).then((opened) => {
        logger.debug("[MessageExternalLink] opened a Markdown link", {
          forceExternal: Boolean(options.forceExternal),
          forceInApp: Boolean(options.forceInApp),
          target: opened,
        });
      });
    },
    [href, onOpenExternalUrl, openWithRouting, platform, workspaceIdentity, workspacePath, workspaceRemoteSessionId],
  );
  const handleClick = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      onClick?.(event);
      if (event.defaultPrevented) {
        return;
      }
      // Shift and Alt keep their browser meaning (new window, download), as do the modifier keys.
      if (event.button !== 0 || event.shiftKey || event.altKey) {
        void handleOpen({ skipCommit: true });
        return;
      }
      void handleOpen({ forceExternal: event.metaKey || event.ctrlKey });
    },
    [handleOpen, onClick],
  );

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <button
          type="button"
          className={cn(
            messageLinkClassName,
            "cursor-pointer bg-transparent p-0 text-left",
            className,
          )}
          title={href}
          // The Markdown link target, read when a selection is quoted (specs/composer-v508-draft-history-quote-paste.md).
          data-markdown-href={href}
          {...props}
          // markdown The external chain was unified to the lower level span, The user sees the link but does not open it.
          // It is still blocked by origin a The label jumped, but no longer put all http/https They are sent to the built-in browser.
          onClick={handleClick}
        >
          {children}
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-44">
        <ContextMenuItem onSelect={() => handleOpen({ forceInApp: true })}>
          {intl.formatMessage({ id: "common.open" })}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => handleOpen({ forceExternal: true })}>
          <ExternalLinkIcon className="size-4" />
          <span>{intl.formatMessage({ id: "chat.previewCards.openExternal" })}</span>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

interface MessageFileLinkButtonProps extends ComponentProps<"button"> {
  fileIconSrc: string;
  fileLink: MessageFileLinkTarget;
  onOpen: () => void;
}

const MessageFileLinkButton = forwardRef<HTMLButtonElement, MessageFileLinkButtonProps>(
  function MessageFileLinkButton(
    { children, className, fileIconSrc, fileLink, onOpen, ...props },
    ref,
  ) {
    return (
      <button
        ref={ref}
        type="button"
        className={cn(messageFileLinkClassName, "cursor-pointer", className)}
        title={fileLink.path}
        onClick={onOpen}
        {...props}
      >
        <FileDisplayIcon src={fileIconSrc} size={16} className="ml-0.5 shrink-0 self-center" />
        <span className="min-w-0 self-baseline truncate">{children}</span>
      </button>
    );
  },
);

interface MessageFileLinkProps {
  className?: string;
  fileIconSrc: string;
  fileLink: MessageFileLinkTarget;
  onOpen: () => void;
}

function MessageFileLink({ className, fileIconSrc, fileLink, onOpen }: MessageFileLinkProps) {
  const { intl } = useOrvletIntl();
  const platform = usePlatform();
  const services = useOptionalServices();
  const fileActions = useFileContextActions();
  const openInEditorContext = useWorkspaceOpenInEditorTarget({
    workspacePath: fileLink.workspacePath,
    workspaceIdentity: fileLink.workspaceIdentity,
    workspaceRemoteSessionId: fileLink.workspaceRemoteSessionId,
  });
  const [editors, setEditors] = useState<EditorInfo[]>([]);
  const [editorsLoaded, setEditorsLoaded] = useState(false);
  const [loadingEditors, setLoadingEditors] = useState(false);
  const sortedEditors = useMemo(
    () =>
      openInEditorContext.isRemoteWorkspace && !openInEditorContext.remoteTarget
        ? []
        : resolveWorkspaceEditorSelection({
            installedEditors: editors,
            selectedEditorId: null,
            remoteTarget: openInEditorContext.remoteTarget,
          }).availableEditors,
    [editors, openInEditorContext],
  );
  const selectedEditor = useMemo(() => {
    const selectedEditorId = readLastSelectedEditorId();
    return (
      sortedEditors.find((editor) => editor.id === selectedEditorId) ?? sortedEditors[0] ?? null
    );
  }, [sortedEditors]);

  const loadEditors = useCallback(async () => {
    if (editorsLoaded || loadingEditors) {
      return;
    }

    setLoadingEditors(true);
    try {
      const installedEditors = await platform.getInstalledEditors();
      setEditors(installedEditors);
      setEditorsLoaded(true);
    } catch (error) {
      logger.warn("[MessageResponse] obtained markdown The link open failed", {
        path: fileLink.path,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setLoadingEditors(false);
    }
  }, [editorsLoaded, fileLink.path, loadingEditors, platform]);

  const handleOpenInEditor = (editor: EditorInfo) => {
    if (!services) {
      logger.warn("[MessageResponse] not confirmed markdown Type of linked file", {
        editorId: editor.id,
        path: fileLink.path,
        error: "workspace-file-service-unavailable",
      });
      return;
    }

    persistLastSelectedEditorId(editor.id);
    void openMessageFileLinkInEditor({
      editorId: editor.id,
      fileLink,
      openInEditor: (editorId, path, options) => platform.openInEditor(editorId, path, options),
      remoteTarget: openInEditorContext.remoteTarget,
      statFile: (params) => services.fileService.stat(params),
    })
      .then((result) => {
        if (result.success) {
          return;
        }

        logger.warn("[MessageResponse] The third party App opened markdown File link failed", {
          editorId: editor.id,
          path: fileLink.path,
          error: result.error ?? "unknown-error",
        });
      })
      .catch((error) => {
        logger.warn("[MessageResponse] not confirmed markdown Type of linked file", {
          editorId: editor.id,
          path: fileLink.path,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  };

  return (
    <ContextMenu onOpenChange={(open) => open && void loadEditors()}>
      <ContextMenuTrigger asChild>
        <MessageFileLinkButton
          className={className}
          fileIconSrc={fileIconSrc}
          fileLink={fileLink}
          onOpen={onOpen}
        >
          {fileLink.label}
        </MessageFileLinkButton>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52">
        <ContextMenuItem onSelect={onOpen}>
          {intl.formatMessage({ id: "common.open" })}
        </ContextMenuItem>
        <ContextMenuSeparator />
        {selectedEditor ? (
          sortedEditors.map((editor) => (
            <ContextMenuItem key={editor.id} onSelect={() => handleOpenInEditor(editor)}>
              <img src={editor.iconDataUrl} alt={editor.name} className="size-4 shrink-0" />
              <span>{editor.name}</span>
            </ContextMenuItem>
          ))
        ) : (
          <ContextMenuItem disabled>
            {intl.formatMessage({
              id: loadingEditors ? "common.loading" : "chat.previewCards.noOpenApps",
            })}
          </ContextMenuItem>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem
          onSelect={() => void fileActions.copyAbsolutePath({ path: fileLink.path })}
        >
          <CopyIcon className="size-4" />
          {intl.formatMessage({ id: "fileActions.copyAbsolutePath" })}
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() =>
            void fileActions.copyRelativePath({
              path: fileLink.path,
              relativePath: fileLink.relativePath ?? fileLink.label,
            })
          }
        >
          <CopyIcon className="size-4" />
          {intl.formatMessage({ id: "fileActions.copyRelativePath" })}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function MessageMarkdownHeading({
  className,
  headingLevel,
  node: _node,
  ...props
}: MarkdownHeadingProps & {
  headingLevel: keyof typeof messageMarkdownHeadingClassNames;
}) {
  const headingClassName = cn(messageMarkdownHeadingClassNames[headingLevel], className);
  const dataStreamdown = `heading-${headingLevel.slice(1)}`;

  if (headingLevel === "h1") {
    return <h1 className={headingClassName} data-streamdown={dataStreamdown} {...props} />;
  }

  if (headingLevel === "h2") {
    return <h2 className={headingClassName} data-streamdown={dataStreamdown} {...props} />;
  }

  if (headingLevel === "h3") {
    return <h3 className={headingClassName} data-streamdown={dataStreamdown} {...props} />;
  }

  if (headingLevel === "h4") {
    return <h4 className={headingClassName} data-streamdown={dataStreamdown} {...props} />;
  }

  if (headingLevel === "h5") {
    return <h5 className={headingClassName} data-streamdown={dataStreamdown} {...props} />;
  }

  return <h6 className={headingClassName} data-streamdown={dataStreamdown} {...props} />;
}

export const messageResponsePropsAreEqual = (
  prevProps: Readonly<MessageResponseProps>,
  nextProps: Readonly<MessageResponseProps>,
): boolean =>
  prevProps.children === nextProps.children &&
  prevProps.linkDefinitions === nextProps.linkDefinitions &&
  prevProps.onTaskChecked === nextProps.onTaskChecked &&
  prevProps.forceCodeWrap === nextProps.forceCodeWrap &&
  nextProps.streaming === prevProps.streaming &&
  nextProps.streamingAnimationKey === prevProps.streamingAnimationKey &&
  nextProps.workspacePath === prevProps.workspacePath &&
  nextProps.workspaceHomePath === prevProps.workspaceHomePath &&
  nextProps.confineImagesToWorkspace === prevProps.confineImagesToWorkspace &&
  nextProps.sourceDirectoryPath === prevProps.sourceDirectoryPath &&
  nextProps.loadRemoteImagesByDefault === prevProps.loadRemoteImagesByDefault &&
  nextProps.workspaceIdentity === prevProps.workspaceIdentity &&
  nextProps.workspaceRemoteSessionId === prevProps.workspaceRemoteSessionId &&
  nextProps.sessionId === prevProps.sessionId &&
  nextProps.readAttachment === prevProps.readAttachment &&
  nextProps.renderOrvletFileCitations === prevProps.renderOrvletFileCitations &&
  nextProps.theme === prevProps.theme &&
  nextProps.codePreviewSettings === prevProps.codePreviewSettings &&
  nextProps.onOpenCodeViewer === prevProps.onOpenCodeViewer &&
  nextProps.onOpenFileLink === prevProps.onOpenFileLink &&
  nextProps.onOpenExternalUrl === prevProps.onOpenExternalUrl;

export const MessageResponse = memo(
  ({
    className,
    streaming = false,
    streamingAnimationKey,
    forceCodeWrap = false,
    linkDefinitions,
    onTaskChecked,
    onOpenCodeViewer,
    onOpenFileLink,
    onOpenExternalUrl,
    renderOrvletFileCitations = false,
    workspacePath,
    workspaceHomePath,
    confineImagesToWorkspace = true,
    sourceDirectoryPath,
    loadRemoteImagesByDefault = false,
    workspaceIdentity,
    workspaceRemoteSessionId,
    sessionId,
    readAttachment,
    theme = "system",
    codePreviewSettings = DEFAULT_CODE_PREVIEW_SETTINGS,
    children,
  }: MessageResponseProps) => {
    const wrapLongLines = forceCodeWrap || codePreviewSettings.wrapLongLines;
    // Row 2481: a task:// reference opens its session in the adjacent split when the shell offers one.
    const splitPaneEntry = useV4SplitPaneEntry();
    const rawMarkdown = useMemo(() => extractCodeText(children), [children]);
    const renderStreaming = streaming;
    const projectedCitationMarkdown = useMemo(
      () =>
        renderOrvletFileCitations
          ? projectOrvletFileCitations(rawMarkdown, { streaming: renderStreaming }).visibleText
          : rawMarkdown,
      [rawMarkdown, renderStreaming, renderOrvletFileCitations],
    );
    // Row 3149: Settings > Appearance > Render math (on unless switched off).
    const renderMath = useOptionalSettingsSnapshot()?.appearancePreferences?.renderMath !== false;
    const normalizeMarkdown = useCallback(
      (text: string) => {
        const prepared = normalizeMarkdownCjkBareUrls(
          normalizeConsecutiveMarkdownImageBlocks(text),
        );
        return rewriteMarkdownArtifactImageSources(
          renderMath
            ? normalizeMessageSingleDollarMath(normalizeBackslashMath(prepared))
            : prepared,
        );
      },
      [renderMath],
    );
    const targetMarkdown = useMemo(() => normalizeMarkdown(projectedCitationMarkdown), [normalizeMarkdown, projectedCitationMarkdown]);
    const interactiveScope = useHtmlWidgetScope();
    const hasNativeAnswer = interactiveScope !== null && hasInteractiveAnswerFence(rawMarkdown);
    // Keep Streamdown's block tree stable after completion; incomplete-Markdown repair still stops.
    const streamdownMode = hasNativeAnswer ? "streaming" : resolveMessageStreamdownMode(renderStreaming);
    const prefersReducedMotion = usePrefersReducedMotion();
    const shouldAnimateReveal = renderStreaming && !prefersReducedMotion;
    // Gen-4 pure CSS streaming reveal: one state object and stable rehype plugin per streaming
    // message so settled history never aliases or recomputes while new text fades in via
    // `@starting-style`. Under prefers-reduced-motion, bypass reveal span wrapping for instant 0ms rendering.
    const [revealState] = useState(createStreamingRevealState);
    const revealPreviousSourceRef = useRef("");
    const revealAnimationKeyRef = useRef(streamingAnimationKey);
    const wasStreamingRef = useRef(renderStreaming);
    if (streamingAnimationKey !== revealAnimationKeyRef.current) {
      resetStreamingRevealState(revealState);
      revealPreviousSourceRef.current = "";
      revealAnimationKeyRef.current = streamingAnimationKey;
    } else if (wasStreamingRef.current && !renderStreaming) {
      // Transitioning streaming -> settled drops any pending reveal schedule so history never replays.
      resetStreamingRevealState(revealState);
    }
    wasStreamingRef.current = renderStreaming;
    if (targetMarkdown !== revealPreviousSourceRef.current) {
      revealState.incremental =
        shouldAnimateReveal &&
        isIncrementalRevealSource(revealPreviousSourceRef.current, targetMarkdown);
    } else {
      revealState.incremental = false;
    }
    useEffect(() => {
      if (shouldAnimateReveal) {
        commitStreamingReveal(revealState);
      } else {
        revealState.pending = [];
        revealState.pendingSchedules.clear();
        revealState.incremental = false;
      }
      revealPreviousSourceRef.current = targetMarkdown;
    });
    const revealPlugin = useMemo(
      () => (shouldAnimateReveal ? createStreamingRevealPlugin(revealState) : null),
      [revealState, shouldAnimateReveal, streamingAnimationKey],
    );
    // Static (non-streaming) messages keep chatStaticProsePlugin static islands; streaming messages
    // swap in the zero-layout-shift reveal plugin (or bare chatRehypeBase under reduced motion).
    const messageRehypePluginsWithReveal = useMemo<PluggableList>(
      () =>
        revealPlugin
          ? [...chatRehypeBase, revealPlugin]
          : renderStreaming
            ? chatRehypeBase
            : onOpenExternalUrl
              ? messageRehypePlugins
              : unroutedChatPlugins,
      [onOpenExternalUrl, renderStreaming, revealPlugin],
    );
    const messageRemarkPlugins = useMemo<PluggableList>(
      () => [
        // The manifestation remarkPlugins will cover Streamdown the default plugins;
        // citation must be presumed GFM Plugins enter together, otherwise the table will degrade to a normal paragraph.
        ...messageDefaultRemarkPlugins,
        // Windows Absolute path link `\.` will be remark The analysis period is consumed as a point conversion
        // rehype The phase is not already seen in the original text. this return must enter into force unconditionally and cannot be hanged on citation under the switch.
        windowsFileLinkEscapeRemarkPlugin,
        ...(renderOrvletFileCitations && workspacePath
          ? [createOrvletFileCitationRemarkPlugin(workspacePath, workspaceHomePath)]
          : []),
      ],
      [renderOrvletFileCitations, workspaceHomePath, workspacePath],
    );
    const responseClassName = cn(
      "size-full text-ui-base leading-[1.75] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
      className,
    );
    const fallbackClassName = cn(responseClassName, "whitespace-pre-wrap break-words");
    const boundaryResetKey = useMemo(
      () =>
        renderStreaming
          ? `streaming:${streamdownMode}`
          : `${streamdownMode}:${renderOrvletFileCitations ? "citations" : "plain"}:${hashMarkdownCacheKey(targetMarkdown)}`,
      [renderStreaming, renderOrvletFileCitations, streamdownMode, targetMarkdown],
    );
    const boundaryScope = useMemo<MessageResponseBoundaryScope>(
      () => ({
        markdownLength: targetMarkdown.length,
        mode: streamdownMode,
        renderStreaming,
      }),
      [renderStreaming, streamdownMode, targetMarkdown.length],
    );
    const codeBlockTheme = useMemo(
      () => resolveMessageCodeTheme(theme, codePreviewSettings),
      [codePreviewSettings, theme],
    );
    const shikiTheme = useMemo(
      () =>
        [codePreviewSettings.lightTheme, codePreviewSettings.darkTheme] as [
          BundledTheme,
          BundledTheme,
        ],
      [codePreviewSettings.lightTheme, codePreviewSettings.darkTheme],
    );
    const streamdownRenderKey = useMemo(() => {
      return (
        buildMessageStreamdownRenderKey({
          attachmentReaderEpoch: getAttachmentReaderEpoch(readAttachment),
          codeBlockTheme,
          fontSizePx: codePreviewSettings.fontSizePx,
          renderOrvletFileCitations,
          sessionId,
          workspacePath,
          workspaceHomePath,
          sourceDirectoryPath,
          loadRemoteImagesByDefault,
          workspaceIdentity,
          workspaceRemoteSessionId,
          wrapLongLines,
        }) + (forceCodeWrap ? ":wrap-locked" : "")
      );
    }, [
      codeBlockTheme,
      codePreviewSettings.fontSizePx,
      wrapLongLines,
      forceCodeWrap,
      loadRemoteImagesByDefault,
      renderOrvletFileCitations,
      readAttachment,
      sessionId,
      sourceDirectoryPath,
      workspaceHomePath,
      workspacePath,
      workspaceIdentity,
      workspaceRemoteSessionId,
    ]);
    const messageCodeConfig = useMemo<MessageCodeConfig>(() => ({
      renderStreaming, fontSizePx: codePreviewSettings.fontSizePx, codeBlockTheme,
      theme, wrapLongLines, forceCodeWrap,
    }), [renderStreaming, codePreviewSettings.fontSizePx, codeBlockTheme, theme, wrapLongLines, forceCodeWrap]);

    // Answer board images take the same approved route as Markdown images in this message.
    const answerImageRenderer = useMemo<AnswerImageRenderer>(
      () => (image) => (
        <MarkdownImage
          src={image.src}
          alt={image.alt}
          className={image.className}
          triggerClassName={image.triggerClassName}
          workspacePath={workspacePath}
          workspaceHomePath={workspaceHomePath}
          confineToWorkspace={confineImagesToWorkspace}
          sourceDirectoryPath={sourceDirectoryPath}
          loadRemoteImagesByDefault={loadRemoteImagesByDefault}
          sessionId={sessionId}
          readAttachment={readAttachment}
        />
      ),
      [confineImagesToWorkspace, loadRemoteImagesByDefault, readAttachment, sessionId, sourceDirectoryPath, workspaceHomePath, workspacePath],
    );
    const taskSourceOffset = useMemo(() => {
      if (!onTaskChecked) return undefined;
      if (rawMarkdown === targetMarkdown) return (start: number) => taskListMarkerOffset(rawMarkdown, start);
      // Track markers through the same normalization as display text. Only accept the map when
      // removing the temporary tags reproduces the displayed document byte for byte.
      let tag = "\uE000";
      while (rawMarkdown.includes(tag)) tag += tag;
      const tagged = rawMarkdown.replace(/\[[ xX]\]/gu, (marker, offset: number) => tag + offset + ":" + marker);
      const positions = new Map<number, number>();
      let removed = 0;
      const untagged = normalizeMarkdown(tagged).replace(new RegExp(tag + "(\\d+):", "gu"), (match, original: string, index: number) => {
        positions.set(index - removed, Number(original));
        removed += match.length;
        return "";
      });
      return (start: number) => {
        const marker = taskListMarkerOffset(targetMarkdown, start);
        return untagged === targetMarkdown && marker !== null ? positions.get(marker) ?? null : null;
      };
    }, [normalizeMarkdown, onTaskChecked, rawMarkdown, targetMarkdown]);
    const messageComponents = useMemo(
      () => ({
        "orvlet-prose": ChatStaticProse,
        a: ({
          children,
          className: linkClassName,
          href,
          node: _node,
        }: ComponentProps<"a"> & { node?: unknown }) => {
          const resolvedHref =
            typeof href === "string" ? stripBalancedAssistantPathQuotes(href) : "";
          // task:// and knowledge:// references (specs/internal-references.md), scoped to this
          // conversation's own workspace.
          const internalTarget = resolveInternalReferenceLink(decodeInternalReferenceHref(resolvedHref), {
            workspacePath,
            workspaceIdentity,
            workspaceRemoteSessionId,
          });
          if (internalTarget?.kind === "task") {
            return (
              <button
                type="button"
                className={cn(messageLinkClassName, linkClassName, "cursor-pointer")}
                title={`Open task ${internalTarget.sessionId}`}
                data-internal-reference="task"
                onClick={() => {
                  const splitTarget = {
                    sessionId: internalTarget.sessionId,
                    workspacePath: internalTarget.workspacePath,
                    ...(internalTarget.workspaceIdentity ? { workspaceIdentity: internalTarget.workspaceIdentity } : {}),
                    ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
                  };
                  if (splitPaneEntry.canOpenSession(splitTarget)) {
                    splitPaneEntry.openSession(splitTarget);
                    return;
                  }
                  requestOpenTaskForApproval({
                    taskId: internalTarget.sessionId,
                    workspacePath: internalTarget.workspacePath,
                    ...(internalTarget.workspaceIdentity
                      ? { workspaceIdentity: internalTarget.workspaceIdentity }
                      : {}),
                  });
                }}
              >
                {children}
              </button>
            );
          }
          if (internalTarget?.kind === "terminal") {
            return (
              <button
                type="button"
                className={cn(messageLinkClassName, linkClassName, "cursor-pointer")}
                title={`Open terminal ${internalTarget.terminalId}`}
                data-internal-reference="terminal"
                onClick={() => requestOpenTerminalLink(internalTarget.terminalId)}
              >
                {children}
              </button>
            );
          }
          const fileLink =
            internalTarget?.kind === "knowledgeDocument"
              ? { path: internalTarget.path, lineNumber: null, columnNumber: null, lineRanges: [] }
              : resolveMarkdownFileLink(workspacePath, resolvedHref, {
                  homePath: workspaceHomePath,
                  ...(sourceDirectoryPath ? { baseDirectoryPath: sourceDirectoryPath } : {}),
                });

          if (fileLink && (onOpenFileLink || onOpenCodeViewer)) {
            const descriptor = resolveFileDisplayDescriptor(fileLink.path);
            const fileName = descriptor.fileName || getPathLeaf(fileLink.path);
            const labelText = extractLinkLabelText(children) || fileName;
            const fileLinkTarget = buildMessageFileLinkTarget({
              href: resolvedHref,
              path: fileLink.path,
              line: fileLink.lineNumber,
              lineRanges: fileLink.lineRanges,
              column: fileLink.columnNumber,
              label: labelText,
              workspacePath,
              workspaceIdentity,
              workspaceRemoteSessionId,
            });
            const fileIconSrc =
              fileLinkTarget.pathKind === "directory"
                ? FOLDER_FILE_ICON_SRC
                : descriptor.fileIconSrc;
            return (
              <MessageFileLink
                className={linkClassName}
                fileIconSrc={fileIconSrc}
                fileLink={fileLinkTarget}
                onOpen={() => {
                  if (onOpenFileLink) {
                    onOpenFileLink(fileLinkTarget);
                    return;
                  }
                  onOpenCodeViewer?.(fileLinkPreviewSource(fileLinkTarget));
                }}
              />
            );
          }

          if (isExternalWebHref(resolvedHref) && onOpenExternalUrl) {
            return (
              <MessageExternalLink
                className={linkClassName}
                href={resolvedHref}
                onOpenExternalUrl={onOpenExternalUrl}
                workspacePath={workspacePath}
                workspaceIdentity={workspaceIdentity}
                workspaceRemoteSessionId={workspaceRemoteSessionId}
              >
                {children}
              </MessageExternalLink>
            );
          }

          return (
            <span
              className={cn(messageLinkClassName, linkClassName)}
              title={resolvedHref || undefined}
            >
              {children}
            </span>
          );
        },
        img: (imageProps: MarkdownImageProps) => (
          <MarkdownImage
            {...imageProps}
            workspacePath={workspacePath}
            workspaceHomePath={workspaceHomePath}
            confineToWorkspace={confineImagesToWorkspace}
            sourceDirectoryPath={sourceDirectoryPath}
            loadRemoteImagesByDefault={loadRemoteImagesByDefault}
            sessionId={sessionId}
            readAttachment={readAttachment}
          />
        ),
        p: MarkdownImageParagraph,
        h1: (headingProps: MarkdownHeadingProps) => (
          <MessageMarkdownHeading {...headingProps} headingLevel="h1" />
        ),
        h2: (headingProps: MarkdownHeadingProps) => (
          <MessageMarkdownHeading {...headingProps} headingLevel="h2" />
        ),
        h3: (headingProps: MarkdownHeadingProps) => (
          <MessageMarkdownHeading {...headingProps} headingLevel="h3" />
        ),
        h4: (headingProps: MarkdownHeadingProps) => (
          <MessageMarkdownHeading {...headingProps} headingLevel="h4" />
        ),
        h5: (headingProps: MarkdownHeadingProps) => (
          <MessageMarkdownHeading {...headingProps} headingLevel="h5" />
        ),
        h6: (headingProps: MarkdownHeadingProps) => (
          <MessageMarkdownHeading {...headingProps} headingLevel="h6" />
        ),
        strong: ({
          className: strongClassName,
          node: _node,
          ...strongProps
        }: MarkdownStrongProps) => (
          <strong className={cn("font-medium", strongClassName)} {...strongProps} />
        ),
        code: MessageMarkdownCode,
        blockquote: MarkdownBlockquote,
        li: taskSourceOffset ? ({ node, ...props }: ComponentProps<"li"> & { node?: { position?: { start: { offset?: number } } } }) => {
          const start = node?.position?.start.offset;
          const offset = start !== undefined && props.className?.split(" ").includes("task-list-item")
            ? taskSourceOffset(start) : null;
          return <TaskMarkerContext.Provider value={offset}><MarkdownListItem {...props} /></TaskMarkerContext.Provider>;
        } : MarkdownListItem,
        ...(onTaskChecked ? { input: function TaskCheckbox({ node, ...props }: ComponentProps<"input"> & { node?: { position?: unknown } }) {
          const offset = useContext(TaskMarkerContext);
          if (offset === null || props.type !== "checkbox" || node?.position) return <input {...props} />;
          return <input {...props} disabled={false} aria-label="Toggle task" onChange={(e) => onTaskChecked(offset, e.currentTarget.checked)} />;
        } } : {}),
        ol: MarkdownOrderedList,
        table: MarkdownTable,
        tbody: MarkdownTableBody,
        td: MarkdownTableCell,
        th: MarkdownTableHead,
        thead: MarkdownTableHeader,
        tr: MarkdownTableRow,
        ul: MarkdownUnorderedList,
      }),
      [
        taskSourceOffset,
        onTaskChecked,
        codeBlockTheme,
        codePreviewSettings.fontSizePx,
        confineImagesToWorkspace,
        wrapLongLines,
        forceCodeWrap,
        onOpenFileLink,
        onOpenCodeViewer,
        onOpenExternalUrl,
        loadRemoteImagesByDefault,
        readAttachment,
        renderStreaming,
        sessionId,
        sourceDirectoryPath,
        theme,
        workspaceHomePath,
        workspacePath,
        workspaceIdentity,
        workspaceRemoteSessionId,
        splitPaneEntry,
      ],
    );

    return (
      <MessageResponseMarkdownBoundary
        className={fallbackClassName}
        fallbackText={targetMarkdown}
        resetKey={boundaryResetKey}
        scope={boundaryScope}
      >
        <MessageCodeConfigContext.Provider value={messageCodeConfig}>
        <AnswerImageRendererContext.Provider value={answerImageRenderer}>
        <Streamdown
          key={streamdownRenderKey}
          className={responseClassName}
          // Streamdown memoization and theme synchronization:
          // Keys ensure code blocks re-render when switching themes, and image renderer closures properly refresh blob URLs.
          // Streaming mode is enabled only during active streaming to prevent incomplete markdown correction from corrupting static messages.
          normalizeHtmlIndentation={onTaskChecked ? false : undefined}
          mode={streamdownMode}
          linkDefinitions={linkDefinitions}
          components={messageComponents}
          parseIncompleteMarkdown={streaming}
          // Streamdown Inbounded code renderer of highlighted-body The code will be high and raw fallback
          // Repeated between setState, Some historical news will be triggered when recovery React #185. be kept here markdown The ability to analyze,
          // But the code blocks change the project’s own stability CodeBlock The renderer.
          // Description: Continuing to close here Streamdown Default link behavior, unified by the above customization a Rendering is taken.
          // So workspace file links and http/https External links can use our safe routing; other protocols remain non-clickable.
          linkSafety={messageLinkSafety}
          plugins={renderMath ? streamdownPlugins : streamdownPluginsWithoutMath}
          controls={STREAMDOWN_CONTROLS}
          // Streamdown of harden Plugins will be customized a renderer Before the file:// Tagged as [blocked].
          // Here first take file URI The costly route href, Let the following resolveMarkdownFileLink Unity to Preview/The document tree opens the logic.
          rehypePlugins={messageRehypePluginsWithReveal}
          remarkPlugins={messageRemarkPlugins}
          shikiTheme={shikiTheme}
          // Keep Streamdown's built-in animation disabled (uncapped stagger and no adaptive pacing);
          // Gen-4 word/codepoint reveal is driven by `messageRehypePluginsWithReveal` above.
          animated={false}
          isAnimating={false}
        >
          {targetMarkdown}
        </Streamdown>
        </AnswerImageRendererContext.Provider>
        </MessageCodeConfigContext.Provider>
      </MessageResponseMarkdownBoundary>
    );
  },
  messageResponsePropsAreEqual,
);

MessageResponse.displayName = "MessageResponse";

export type MessageToolbarProps = ComponentProps<"div">;

export const MessageToolbar = ({ className, children, ...props }: MessageToolbarProps) => (
  <div className={cn("mt-4 flex w-full items-center justify-between gap-4", className)} {...props}>
    {children}
  </div>
);
