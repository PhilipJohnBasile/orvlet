// Page comments under the Browser toolbar (specs/browser-use.md, "Page comments"): the draft form
// for a picked element and the list of saved comments with Send to agent.
import { isWebElementContextCurrent } from "@/lib/webElementContext.js";
import { useMemo, useRef, useState } from "react";
import { MessageSquareIcon, MicIcon, SendIcon, SquareIcon, XIcon } from "lucide-react";
import { TID_BROWSER_COMMENTS_BAR } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { isEmptyPageAnnotationRegistration, type PageAnnotationRegistration } from "@orvlet/shared/page-annotation-api";
import { BrowserPageAnnotationPanel } from "@/browser-use/BrowserPageAnnotationPanel.js";
import { useDictation } from "@/hooks/useDictation.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { DictationTarget } from "@/lib/dictationInsertion.js";
import {
  describePickedElement,
  type BrowserPageCommentsState,
} from "@/browser-use/useBrowserPageComments.js";
import type { ContinuousDictationOrigin } from "@/voice/continuousDictationStore.js";

export function BrowserCommentsBar({
  state,
  registration,
  onControl,
}: {
  state: BrowserPageCommentsState;
  /** What the page registered through window.orvletAnnotations (row 1815). */
  registration?: PageAnnotationRegistration;
  onControl?: (id: string, value: string | boolean) => void;
}) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const t = (id: string, values?: Record<string, string>) => intl.formatMessage({ id }, values);
  const [text, setText] = useState("");
  const [presetId, setPresetId] = useState<string | undefined>(undefined);
  const formContainerRef = useRef<HTMLFormElement | null>(null);
  const baseTextBeforeDictationRef = useRef("");
  const textRef = useRef(text);
  textRef.current = text;
  const { comments, draft } = state;
  const dictationTarget = useMemo<DictationTarget>(
    () => ({
      begin: () => {
        baseTextBeforeDictationRef.current = textRef.current;
      },
      update: (spoken: string) => {
        const prefix = baseTextBeforeDictationRef.current.trimEnd();
        const combined = prefix ? `${prefix} ${spoken.trimStart()}` : spoken;
        setText(combined);
      },
      commit: () => {
        baseTextBeforeDictationRef.current = textRef.current;
      },
      revert: () => {
        setText(baseTextBeforeDictationRef.current);
      },
    }),
    [],
  );
  const dictationOrigin = useMemo<ContinuousDictationOrigin>(
    () => ({ kind: "browser-annotation", pageKey: state.currentPageKey }),
    [state.currentPageKey],
  );
  const dictation = useDictation({
    platform,
    target: dictationTarget,
    containerRef: formContainerRef,
    originTarget: dictationOrigin,
    enabled: Boolean(draft),
  });
  const isDictating =
    dictation.state.phase === "listening" ||
    dictation.state.phase === "preparing" ||
    dictation.state.phase === "requesting";
  const showPageAnnotations = Boolean(registration && !isEmptyPageAnnotationRegistration(registration) && (draft || state.isCommenting));
  if (!draft && comments.length === 0 && !showPageAnnotations) return null;

  const save = () => {
    if (state.saveDraft(text, presetId)) {
      setText("");
      setPresetId(undefined);
    }
    else
      toast("Element context is stale. Select the element again before saving feedback.", {
        variant: "warning",
      });
  };

  return (
    <div
      className="max-h-64 shrink-0 overflow-y-auto border-b border-border bg-background-alt px-3 py-2"
      data-testid={TID_BROWSER_COMMENTS_BAR}
    >
      {showPageAnnotations && registration ? (
        <BrowserPageAnnotationPanel
          registration={registration}
          hasDraft={Boolean(draft)}
          selectedPresetId={presetId}
          onAnnotateTarget={(id) => void state.annotateTarget(id)}
          onPreset={(id) => {
            const preset = registration.presets.find((entry) => entry.id === id);
            if (!preset) return;
            setPresetId(id);
            setText(preset.comment);
          }}
          onControl={(id, value) => onControl?.(id, value)}
        />
      ) : null}
      {draft ? (
        <form
          ref={formContainerRef}
          className="mb-2 flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <div className="truncate text-ui-sm text-foreground-subtle">
            {t("browser.comments.formTitle", { element: describePickedElement(draft) })}
          </div>
          <Textarea
            autoFocus
            value={text}
            rows={2}
            placeholder={t("browser.comments.placeholder")}
            aria-label={t("browser.comments.placeholder")}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                save();
              } else if (event.key === "Escape") {
                event.preventDefault();
                setText("");
                setPresetId(undefined);
                state.cancelDraft();
              }
            }}
          />
          <div className="flex items-center justify-between gap-2">
            {dictation.available ? (
              <Button
                type="button"
                variant={isDictating ? "secondary" : "outline"}
                size="sm"
                aria-pressed={isDictating}
                aria-label={isDictating ? "Stop dictating annotation" : "Dictate annotation"}
                data-testid="browser-annotation-dictate"
                onClick={dictation.toggle}
              >
                {isDictating ? <SquareIcon className="size-3.5" /> : <MicIcon className="size-3.5" />}
                {isDictating ? "Stop dictation" : "Dictate"}
              </Button>
            ) : (
              <span />
            )}
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  if (isDictating) dictation.cancel();
                  setText("");
                  setPresetId(undefined);
                  state.cancelDraft();
                }}
              >
                {t("browser.comments.cancelDraft")}
              </Button>
              <Button type="submit" size="sm" disabled={!text.trim()}>
                {t("browser.comments.add")}
              </Button>
            </div>
          </div>
        </form>
      ) : null}
      {comments.length > 0 ? (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <MessageSquareIcon className="size-4 text-foreground-subtle" />
            <span className="flex-1 text-ui-sm font-medium text-foreground">
              {t("browser.comments.title", { count: String(comments.length) })}
            </span>
            <Button type="button" variant="ghost" size="sm" onClick={state.clearComments}>
              {t("browser.comments.clear")}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                const sent = state.sendComments();
                if (sent > 0) toast(t("browser.comments.sent", { count: String(sent) }));
                else
                  toast(
                    "Feedback was kept. Select stale elements again, or remove a reference if the attachment limit was reached.",
                    { variant: "warning" },
                  );
              }}
            >
              <SendIcon className="size-3.5" />
              {t("browser.comments.send")}
            </Button>
          </div>
          <ol className="flex flex-col gap-1">
            {comments.map((comment) => (
              <li
                key={comment.id}
                className="flex items-start gap-2 rounded-md px-1 py-1 hover:bg-surface-hover"
              >
                <span className="mt-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-brand px-1.5 text-ui-xs font-semibold text-foreground-inverse">
                  {comment.number}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-ui-xs text-foreground-subtle">
                    {describePickedElement(comment.payload)}
                    {!isWebElementContextCurrent(comment) ? " · Stale selection" : ""}
                    {comment.pageKey !== state.currentPageKey
                      ? ` · ${t("browser.comments.otherPage")}`
                      : ""}
                  </div>
                  <input
                    className="w-full bg-transparent text-ui-sm text-foreground outline-none"
                    value={comment.text}
                    aria-label={t("browser.comments.placeholder")}
                    onChange={(event) => state.editComment(comment.id, event.target.value)}
                  />
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("browser.comments.remove")}
                  title={t("browser.comments.remove")}
                  onClick={() => state.removeComment(comment.id)}
                >
                  <XIcon className="size-3.5" />
                </Button>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </div>
  );
}
