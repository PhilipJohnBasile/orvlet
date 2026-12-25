// File viewer tools (specs/review-and-diff.md): go to line, lazy blame and path copy variants.
// PreviewPane owns the file; this hook owns the tool state so PreviewPane only wires it in.
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { nanoid } from "nanoid";
import type { IGitService } from "@orvlet/services";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { relativePathInside } from "@/GitPane/reviewState.js";
import {
  buildBlameGutterCss,
  formatBlameDetail,
  useCodeViewerBlame,
  type BlameLabels,
} from "@/lib/codeViewerBlame.js";
import {
  formatCodeViewerGoToLineShortcut,
  isCodeViewerGoToLineShortcut,
  parseGoToLineInput,
} from "@/lib/codeViewerShortcuts.js";
import { logger } from "@/logger.js";
import type { CodeViewerExtras } from "@/previewPaneCodeContent.js";

export function useCodeViewerFileTools(params: {
  /** Only plain workspace files get the tools; null disables them. */
  path: string | null;
  content: string | null;
  workspacePath: string | null | undefined;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  gitService: Pick<IGitService, "getBlame" | "getRepositorySummary"> | null;
  /** A line the file was opened at (specs/app-control-tools.md); applied once per request id. */
  initialLine?: CodeViewerExtras["goToLine"];
}) {
  const { path, content, workspacePath, workspaceIdentity, gitService, initialLine } = params;
  const { intl } = useOrvletIntl();
  const [goToLineOpen, setGoToLineOpen] = useState(false);
  const [goToLineValue, setGoToLineValue] = useState("");
  const [goToLineError, setGoToLineError] = useState<string | null>(null);
  const [manualJump, setManualJump] = useState<{ key: string; line: number; requestId: string } | null>(null);
  const [blameEnabled, setBlameEnabled] = useState(false);
  const [visibleRange, setVisibleRange] = useState<{ startLine: number; endLine: number } | null>(null);
  const [hoverLine, setHoverLine] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const enabled = Boolean(path && content !== null);
  const lineCount = useMemo(() => (content === null ? 0 : content.split("\n").length), [content]);
  const jumpKey = JSON.stringify([
    workspaceIdentity?.trim() || workspacePath, params.workspaceRemoteSessionId, path, initialLine?.requestId,
  ]);
  const line = initialLine?.line;
  const ranges = initialLine?.ranges;
  const requestId = initialLine?.requestId;
  const goToLine = useMemo<CodeViewerExtras["goToLine"]>(() => {
    if (manualJump?.key === jumpKey) return manualJump;
    if (!enabled || !line || !requestId) return null;
    const limit = Math.max(1, lineCount);
    const clipped = ranges?.filter((range) => range.startLine <= limit)
      .map((range) => ({ ...range, endLine: Math.min(range.endLine, limit) }));
    if (ranges?.length && !clipped?.length) return null;
    return { line: Math.min(Math.max(1, line), limit), requestId, ranges: clipped?.length ? clipped : undefined };
  }, [enabled, jumpKey, line, lineCount, manualJump, ranges, requestId]);
  const contentKey = useMemo(
    () => (content === null ? "" : `${content.length}:${content.slice(0, 64)}:${content.slice(-64)}`),
    [content],
  );
  const blameLabels = useMemo<BlameLabels>(
    () => ({ notCommitted: intl.formatMessage({ id: "codeViewer.blame.notCommitted" }) }),
    [intl],
  );
  const getBlame = useMemo(
    () => (gitService ? gitService.getBlame.bind(gitService) : null),
    [gitService],
  );
  const blame = useCodeViewerBlame({
    enabled: enabled && blameEnabled,
    getBlame,
    workspacePath,
    workspaceIdentity,
    path,
    contentKey,
    visibleRange,
  });

  const openGoToLine = useCallback(() => {
    if (!enabled) return;
    setGoToLineOpen(true);
    setGoToLineError(null);
    requestAnimationFrame(() => inputRef.current?.select());
  }, [enabled]);

  const submitGoToLine = useCallback(() => {
    const parsed = parseGoToLineInput(goToLineValue, lineCount);
    if (!parsed) {
      setGoToLineError(intl.formatMessage({ id: "codeViewer.goToLine.invalid" }, { count: lineCount }));
      return;
    }
    setManualJump({ key: jumpKey, line: parsed.line, requestId: nanoid() });
    setGoToLineOpen(false);
    setGoToLineError(null);
  }, [goToLineValue, intl, jumpKey, lineCount]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (!enabled || !isCodeViewerGoToLineShortcut(event)) return;
      event.preventDefault();
      event.stopPropagation();
      openGoToLine();
    },
    [enabled, openGoToLine],
  );

  // The highlighted code lives in a shadow root whose pointer handling can keep focus where it was;
  // focusing the viewer explicitly makes the viewer-scoped shortcut reachable after a click.
  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const container = event.currentTarget;
    if (!container.contains(document.activeElement)) {
      container.focus({ preventScroll: true });
    }
  }, []);

  const copyVariant = useCallback(
    async (variant: "repo" | "project") => {
      if (!path) return;
      let text: string | null = null;
      if (variant === "project") {
        text = relativePathInside(workspacePath, path);
      } else if (gitService && workspacePath) {
        try {
          const summary = await gitService.getRepositorySummary({ workspacePath });
          text = summary.isRepository ? relativePathInside(summary.repoRoot, path) : null;
        } catch (error) {
          logger.warn("[CodeViewerFileTools] Reading the repository root failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      try {
        await navigator.clipboard.writeText(text ?? path);
        toast(intl.formatMessage({ id: "git.changeContext.copied" }), { dedupeKey: "code-viewer-copy" });
      } catch {
        toast(intl.formatMessage({ id: "git.changeContext.copyFailed" }), { variant: "warning" });
      }
    },
    [gitService, intl, path, workspacePath],
  );

  const gutterCss = useMemo(
    () => (blameEnabled ? buildBlameGutterCss(blame.lines.values(), blameLabels) : ""),
    [blame.lines, blameEnabled, blameLabels],
  );
  const extras = useMemo<CodeViewerExtras | undefined>(
    () =>
      enabled
        ? {
            goToLine,
            gutterCss,
            onHoverLine: blameEnabled ? setHoverLine : undefined,
            onVisibleLinesChange: blameEnabled ? setVisibleRange : undefined,
          }
        : undefined,
    [blameEnabled, enabled, goToLine, gutterCss],
  );

  const hoveredBlame = hoverLine === null ? null : blame.lines.get(hoverLine);
  const blameStatusText = !blameEnabled
    ? null
    : blame.status.status === "unavailable"
      ? intl.formatMessage({ id: "codeViewer.blame.unavailable" }, { message: blame.status.message })
      : hoveredBlame
        ? `${hoverLine}: ${formatBlameDetail(hoveredBlame, blameLabels)}`
        : blame.status.status === "loading"
          ? intl.formatMessage({ id: "codeViewer.blame.loading" })
          : intl.formatMessage({ id: "codeViewer.blame.hint" });

  const goToLineBar = goToLineOpen ? (
    <div className="flex items-center gap-2 border-b border-border px-3 py-1.5" data-testid="code-viewer-go-to-line">
      <label className="shrink-0 text-ui-sm text-foreground-subtle" htmlFor="code-viewer-go-to-line-input">
        {intl.formatMessage({ id: "codeViewer.goToLine.label" })}
      </label>
      <Input
        id="code-viewer-go-to-line-input"
        ref={inputRef}
        autoFocus
        value={goToLineValue}
        inputMode="numeric"
        placeholder={intl.formatMessage({ id: "codeViewer.goToLine.placeholder" }, { count: lineCount })}
        className="h-7 max-w-64 text-ui-base"
        onChange={(event) => {
          setGoToLineValue(event.currentTarget.value);
          setGoToLineError(null);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            submitGoToLine();
          } else if (event.key === "Escape") {
            event.preventDefault();
            setGoToLineOpen(false);
          }
        }}
        onBlur={() => setGoToLineOpen(false)}
      />
      {goToLineError ? <span className="text-ui-sm text-warning">{goToLineError}</span> : null}
    </div>
  ) : null;

  const blameStatusBar =
    blameStatusText === null ? null : (
      <div
        className="truncate border-t border-border px-3 py-1 text-ui-sm text-foreground-subtle"
        data-testid="code-viewer-blame-status"
        title={blameStatusText}
      >
        {blameStatusText}
      </div>
    );

  return {
    enabled,
    extras,
    handleKeyDown,
    handlePointerDown,
    openGoToLine,
    goToLineShortcutLabel: formatCodeViewerGoToLineShortcut(),
    blameEnabled,
    setBlameEnabled,
    copyRepoRelativePath: () => void copyVariant("repo"),
    copyProjectRelativePath: () => void copyVariant("project"),
    goToLineBar,
    blameStatusBar,
  };
}
