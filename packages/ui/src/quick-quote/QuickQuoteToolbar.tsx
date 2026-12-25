// Quick-quote toolbar (specs/quick-quote-toolbar.md, row 2675): selecting text in an Orvlet surface
// copies it and shows a small menu that quotes it into the current task's composer, asks for a
// translation, or asks about it. The surface switches live in Settings → General. Nothing is sent:
// every action appends to the composer. A selection in another application is not seen here; that
// needs the Accessibility grant and is described in the spec as the remaining gap.
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  buildQuickAskPrompt,
  buildQuickQuotePrompt,
  QUICK_QUOTE_MAX_CHARS,
  quickQuoteEnabledFor,
  quickQuoteSurfaceOf,
  localeLanguageName,
  type QuickQuoteSurface,
} from "@orvlet/shared";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { dispatchComposerAppend, dispatchComposerQuote } from "@/v4/composer/composerQuoteInsert.js";
import { isSelectionKeyDown, observeDocumentSelectAll, selectionOwner, selectionWithinOneTree, trackKeyboardRange } from "@/lib/selectionRangeContent.js";
import { projectConversationSelection } from "@/lib/htmlPasteToMarkdown.js";
import { hasExcludedConversationSelectionEndpoint } from "@/lib/conversationSelectionGuard.js";
import { toast } from "@/components/ui/toast.js";

interface QuoteState {
  surface: QuickQuoteSurface;
  text: string;
  center: number;
  top: number;
  bottom: number;
}

const OTHER_SELECTION_OWNER = "[contenteditable]:not([contenteditable=false]), [data-markdown-selection-owner]";

function excludesQuote(node: Node) {
  const element = node.nodeType === 1 ? node as Element : node.parentElement;
  return element?.closest(OTHER_SELECTION_OWNER) || hasExcludedConversationSelectionEndpoint(element, element);
}

export function QuickQuoteToolbar({ ownerDocument = globalThis.document }: { ownerDocument?: Document }) {
  const view = ownerDocument?.defaultView;
  const { locale } = useOrvletIntl();
  const { settings } = useSettings();
  const opener = useArtifactOpener();
  const surfaces = settings?.quickQuoteSurfaces;
  const [state, setState] = useState<QuoteState | null>(null);
  const lastCopied = useRef<string | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const surfaceEnabled = (surface: QuickQuoteSurface) =>
    quickQuoteEnabledFor(surfaces, surface);

  const close = useCallback(() => setState(null), []);

  useEffect(() => {
    if (!view) return;
    let pending: number | undefined;
    const inspect = () => {
      const selection = view.getSelection();
      const range = selection && selectionWithinOneTree(selection);
      if (!selection || !range) {
        setState(null);
        return;
      }
      if (excludesQuote(range.startContainer) || excludesQuote(range.endContainer)) {
        setState(null);
        return;
      }
      const startElement = selectionOwner(range.startContainer);
      const endElement = selectionOwner(range.endContainer);
      if (!startElement || !endElement || excludesQuote(startElement) || excludesQuote(endElement)) return close();
      const region = startElement.closest("[data-quick-quote-surface]");
      if (!region || region !== endElement.closest("[data-quick-quote-surface]")) return close();
      const surface = quickQuoteSurfaceOf(startElement, endElement);
      const text = surface && surfaceEnabled(surface)
        ? projectConversationSelection(range, selection.toString().trim(), QUICK_QUOTE_MAX_CHARS)?.text
        : null;
      if (!surface || !text) {
        setState(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;
      if (lastCopied.current !== text) {
        lastCopied.current = text;
        // The row's copy-on-select: selecting the text puts it on the clipboard.
        void view.navigator.clipboard?.writeText(text).catch(() => undefined);
      }
      setState({ surface, text, center: rect.left + rect.width / 2, top: rect.top, bottom: rect.bottom });
    };
    const onChange = () => {
      const selection = view.getSelection();
      if (!selection || (selection.isCollapsed && !selectionWithinOneTree(selection))) setState(null);
    };
    const onPointerUp = (event: MouseEvent) => {
      view.clearTimeout(pending);
      // The child selection survives focus moving to the opener. An action is not a new selection.
      if (menuRef.current && event.composedPath().includes(menuRef.current)) return;
      pending = view.setTimeout(inspect, 0);
    };
    const onRangeKey = (event: KeyboardEvent) => {
      if (!isSelectionKeyDown(event) || (menuRef.current && event.composedPath().includes(menuRef.current))) return;
      inspectRangeChange();
    };
    const inspectRangeChange = () => {
      view.clearTimeout(pending);
      const changed = trackKeyboardRange(ownerDocument);
      pending = view.setTimeout(() => {
        if (changed()) inspect();
      }, 0);
    };
    const stopSelectAll = observeDocumentSelectAll(ownerDocument, inspectRangeChange);
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Stop listens at the window on keydown. Only an open toolbar owns this press.
      if (event.type === "keydown" && menuRef.current) event.preventDefault();
      view.clearTimeout(pending);
      setState(null);
    };
    ownerDocument.addEventListener("mouseup", onPointerUp, true);
    ownerDocument.addEventListener("keydown", onRangeKey);
    ownerDocument.addEventListener("keydown", onEscape, true);
    ownerDocument.addEventListener("keyup", onEscape, true);
    ownerDocument.addEventListener("selectionchange", onChange);
    return () => {
      view.clearTimeout(pending);
      stopSelectAll();
      ownerDocument.removeEventListener("mouseup", onPointerUp, true);
      ownerDocument.removeEventListener("keydown", onRangeKey);
      ownerDocument.removeEventListener("keydown", onEscape, true);
    ownerDocument.removeEventListener("keyup", onEscape, true);
      ownerDocument.removeEventListener("selectionchange", onChange);
    };
    // settings changes re-bind so a surface switched off stops showing the toolbar immediately
    // eslint-disable-next-line react-hooks/exhaustive-deps -- surfaces is read through surfaceEnabled
  }, [surfaces?.join("|"), close, view, ownerDocument]);

  useEffect(() => {
    if (!state || !view) return;
    const menu = menuRef.current;
    if (!menu) return;
    const place = () => {
      const rect = menu.getBoundingClientRect();
      const left = Math.max(12, Math.min(view.innerWidth - rect.width - 12, state.center - rect.width / 2));
      const top = state.top - rect.height - 8 >= 12 ? state.top - rect.height - 8 : state.bottom + 8;
      menu.style.left = `${left}px`;
      menu.style.top = `${Math.max(12, Math.min(view.innerHeight - rect.height - 12, top))}px`;
    };
    place();
    view.addEventListener("resize", place);
    return () => view.removeEventListener("resize", place);
  }, [state, view]);

  if (!state || !view || !surfaceEnabled(state.surface)) return null;

  const workspaceKey = opener?.workspaceIdentity?.trim() || opener?.workspacePath || "";
  const targetSessionId = opener?.taskId ?? "";
  const canAppend = Boolean(targetSessionId && workspaceKey);

  const append = (markdown: string, failure: string) => {
    if (!canAppend) {
      toast(failure);
      return;
    }
    const accepted = dispatchComposerAppend({ targetSessionId, workspaceKey, markdown });
    if (!accepted) toast(failure);
    close();
  };

  return createPortal(
    <div
      ref={menuRef}
      role="toolbar"
      aria-label="Selection actions"
      data-testid="quick-quote-toolbar"
      data-quick-quote-surface={state.surface}
      style={{ width: "max-content", maxWidth: Math.min(576, view.innerWidth - 24), left: 12, top: 12 }}
      className="fixed z-50 flex overflow-hidden rounded-lg border border-popover-border bg-menu text-ui-sm text-foreground shadow-md"
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
    >
      <button
        type="button"
        className="px-2.5 py-1.5 hover:bg-menu-hover"
        data-quick-quote-action="quote"
        onClick={() => {
          if (!canAppend) {
            toast("Open this task's composer to quote the selection.");
            return;
          }
          dispatchComposerQuote({
            targetSessionId,
            workspaceKey,
            text: state.text,
            sourceRowId: 0,
          });
          close();
        }}
      >
        Quote in task
      </button>
      <div className="w-px shrink-0 bg-border" />
      <button
        type="button"
        className="px-2.5 py-1.5 hover:bg-menu-hover"
        data-quick-quote-action="translate"
        onClick={() =>
          append(
            buildQuickQuotePrompt(state.text, localeLanguageName(locale)),
            "Open this task's composer to translate the selection.",
          )
        }
      >
        Translate
      </button>
      <div className="w-px shrink-0 bg-border" />
      <button
        type="button"
        className="px-2.5 py-1.5 hover:bg-menu-hover"
        data-quick-quote-action="ask"
        onClick={() => append(buildQuickAskPrompt(state.text), "Open this task's composer to ask about the selection.")}
      >
        Ask about it
      </button>
    </div>,
    ownerDocument.body,
  );
}
