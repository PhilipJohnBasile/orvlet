// Quick Entry panel (specs/desktop-windows.md, section 3). It has no service connection: it shows
// the target project reported by Main and hands the text back to Main. Return asks here (the panel
// shows the conversation Main relays from the owning main window, and Return sends follow-ups);
// ⌘Return starts the task in a main window. Shift+Return inserts a line break, Escape closes.
// Typing `/` picks an ask preset, which fixes the model and the agent profile's instructions
// (row 2451); a pasted image travels with the question for vision models.
// Dictation (specs/voice-input.md) writes into the field through Main's on-device voice helper.
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { FolderIcon, ImageIcon, XIcon } from "lucide-react";
import {
  QUICK_ENTRY_TEXT_MAX_CHARS,
  parseQuickEntryPreset,
  quickEntryPresetLabel,
  quickEntryPresetSuggestions,
  type QuickEntryConversationAction,
  type QuickEntryConversationView,
  type QuickEntryImage,
  type QuickEntryPreset,
  type QuickEntryStatusContext,
  type QuickEntryTarget,
} from "@orvlet/shared";
import { Kbd } from "@/components/ui/kbd.js";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { useDictation, type VoiceDictationPlatform } from "@/hooks/useDictation.js";
import { useTextareaDictationTarget } from "@/hooks/useTextareaDictationTarget.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { setDictationBindings } from "@/lib/dictationShortcuts.js";
import { isDictationActive, isDictationProblem } from "@/lib/dictationState.js";
import { formatShortcutBindingLabel } from "@/shortcuts/label.js";
import { DictationButton, DictationProblemNotice } from "@/voice/DictationControls.js";
import { QuickEntryConversation } from "./QuickEntryConversation.js";

/** Main's calls for the panel conversation. */
export interface QuickEntryConversationBridge {
  get: () => Promise<QuickEntryConversationView | null>;
  onChange: (callback: (view: QuickEntryConversationView | null) => void) => () => void;
  action: (action: QuickEntryConversationAction) => void;
}

/** Whether Return may send a follow-up to the panel conversation now. Pure. */
export function canSendQuickEntryFollowUp(view: QuickEntryConversationView | null): boolean {
  return Boolean(view?.taskId && !view.error && !view.sending && view.detail?.canReply);
}

export interface QuickEntryPanelProps {
  isMac: boolean;
  getTarget: () => Promise<QuickEntryTarget | null>;
  /** Main shows the panel again (a new Quick Entry): refresh the target, clear and focus the field. */
  onShown: (callback: () => void) => () => void;
  submit: (text: string, mode: "open" | "ask", preset?: string, image?: QuickEntryImage) => void;
  close: () => void;
  /** The `/command` ask presets Settings configured (row 2451). */
  getPresets?: () => Promise<QuickEntryPreset[]>;
  /** Bounded read-only waiting-approval & resident local model status from Main. */
  getContext?: () => Promise<QuickEntryStatusContext | null>;
  /** Focuses/opens the first waiting task safely in Orvlet (never auto-approves). */
  openWaiting?: () => void;
  /** The panel conversation; absent in builds without it (Return then starts in a main window). */
  conversation?: QuickEntryConversationBridge;
  /** Voice input calls of the preload bridge; absent where dictation is not offered. */
  voice?: VoiceDictationPlatform;
}

function formatQuickEntryModelSize(bytes: number | undefined): string | undefined {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return undefined;
  return `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GB`;
}

/** The text after a leading `/` with no space after it: what the preset menu matches. Pure. */
export function quickEntryPresetQuery(text: string): string | null {
  if (!text.startsWith("/")) return null;
  const command = text.slice(1);
  return /\s/u.test(command) ? null : command;
}

/** A pasted image as the panel sends it; undefined for anything that is not a supported image. Pure. */
export function quickEntryImageFromFile(file: File): Promise<QuickEntryImage | undefined> {
  const mime = file.type.toLowerCase();
  if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/webp" && mime !== "image/gif") {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onerror = () => resolve(undefined);
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        resolve(undefined);
        return;
      }
      const comma = result.indexOf(",");
      if (comma < 0) {
        resolve(undefined);
        return;
      }
      resolve({
        dataBase64: result.slice(comma + 1),
        mime,
        fileName: file.name?.trim() || `pasted.${mime.split("/")[1] ?? "png"}`,
      });
    };
    reader.readAsDataURL(file);
  });
}

export function QuickEntryPanel({
  isMac,
  getTarget,
  onShown,
  submit,
  close,
  voice,
  conversation,
  getPresets,
  getContext,
  openWaiting,
}: QuickEntryPanelProps) {
  const { intl } = useOrvletIntl();
  const [text, setText] = useState("");
  const [target, setTarget] = useState<QuickEntryTarget | null>(null);
  const [statusContext, setStatusContext] = useState<QuickEntryStatusContext | null>(null);
  const [view, setView] = useState<QuickEntryConversationView | null>(null);
  const [presets, setPresets] = useState<readonly QuickEntryPreset[]>([]);
  const [image, setImage] = useState<QuickEntryImage | null>(null);
  const fieldRef = useRef<HTMLTextAreaElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const dictationTarget = useTextareaDictationTarget(fieldRef, setText, QUICK_ENTRY_TEXT_MAX_CHARS);
  const dictation = useDictation({ platform: voice, target: dictationTarget, containerRef: mainRef, enabled: isMac });
  const [toggleLabel, setToggleLabel] = useState<string | undefined>(undefined);
  const cancelDictation = dictation.cancel;

  useEffect(() => {
    if (!voice?.getVoicePreferences || !isMac) return;
    let alive = true;
    void voice
      .getVoicePreferences()
      .then((preferences) => {
        if (!alive) return;
        setDictationBindings({ toggle: preferences.toggleBindings, pushToTalk: preferences.pushToTalkBindings });
        const first = preferences.toggleBindings[0];
        setToggleLabel(first ? formatShortcutBindingLabel(first) : undefined);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [isMac, voice]);

  // The panel hides when it loses focus; a dictation must not keep listening behind it. While the
  // macOS permission prompt is up the panel is already hidden by Main.
  useEffect(() => {
    const handleBlur = () => {
      if (dictation.state.phase !== "requesting") cancelDictation();
    };
    window.addEventListener("blur", handleBlur);
    return () => window.removeEventListener("blur", handleBlur);
  }, [cancelDictation, dictation.state.phase]);

  const refresh = useCallback(() => {
    cancelDictation();
    setText("");
    setImage(null);
    void getTarget()
      .then(setTarget)
      .catch(() => setTarget(null));
    void getPresets?.()
      .then(setPresets)
      .catch(() => setPresets([]));
    void getContext?.()
      .then(setStatusContext)
      .catch(() => setStatusContext(null));
    void conversation
      ?.get()
      .then(setView)
      .catch(() => setView(null));
    requestAnimationFrame(() => fieldRef.current?.focus());
  }, [cancelDictation, conversation, getContext, getPresets, getTarget]);

  useEffect(() => {
    refresh();
    return onShown(refresh);
  }, [onShown, refresh]);

  useEffect(() => conversation?.onChange(setView), [conversation]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    // Escape during dictation is consumed by the dictation shortcut listener (it cancels).
    if (event.key === "Escape" && !isDictationActive(dictation.state.phase)) {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      const open = event.metaKey || event.ctrlKey;
      if (view && open) {
        // ⌘Return in a conversation opens its task in Orvlet.
        if (view.taskId) conversation?.action("open");
        return;
      }
      // Without the conversation bridge Return keeps starting the task in a main window.
      const mode = open || !conversation ? "open" : "ask";
      if (mode === "open") {
        if (!text.trim()) return;
        submit(text, "open");
        setText("");
        return;
      }
      if (view && !canSendQuickEntryFollowUp(view)) return;
      // `/command` fixes the model and the profile's instructions; a pasted image travels with the
      // question (row 2451). An image alone still asks something.
      const parsed = parseQuickEntryPreset(text, presets);
      const message =
        (parsed?.text ?? text).trim() ||
        (image ? intl.formatMessage({ id: "quickEntry.image.defaultPrompt" }) : "");
      if (!message) return;
      submit(message, "ask", parsed?.preset.command, image ?? undefined);
      setText("");
      setImage(null);
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const file = Array.from(event.clipboardData?.files ?? []).find((candidate) =>
      candidate.type.toLowerCase().startsWith("image/"),
    );
    if (!file) return;
    event.preventDefault();
    void quickEntryImageFromFile(file).then((next) => {
      if (next) setImage(next);
    });
  };

  const activePreset = parseQuickEntryPreset(text, presets)?.preset;
  const presetQuery = quickEntryPresetQuery(text);
  const presetSuggestions = useMemo(
    () => (presetQuery === null ? [] : quickEntryPresetSuggestions(presetQuery, presets)),
    [presetQuery, presets],
  );

  const applyPreset = (preset: QuickEntryPreset) => {
    setText(`/${preset.command} `);
    requestAnimationFrame(() => fieldRef.current?.focus());
  };

  const targetLabel = target
    ? intl.formatMessage({ id: "quickEntry.target" }, { project: target.label })
    : intl.formatMessage({ id: "quickEntry.targetNone" });

  const loadedLocalModel = statusContext?.loadedLocalModel;
  const loadedModelSize = formatQuickEntryModelSize(loadedLocalModel?.weightsBytes);
  const waitingCount = statusContext?.waitingCount ?? 0;

  return (
    <main
      ref={mainRef}
      className="flex h-screen flex-col overflow-hidden rounded-xl border border-popover-border bg-popover text-foreground"
    >
      <div className="flex h-9 shrink-0 items-center gap-2 px-4 pt-2 text-ui-caption text-foreground-subtle [app-region:drag]">
        <FolderIcon className="size-3.5 shrink-0" aria-hidden="true" />
        <h1 className="min-w-0 flex-1 truncate text-ui-caption font-normal" title={target?.workspacePath}>
          {targetLabel}
        </h1>
        {loadedLocalModel ? (
          <span
            className="inline-flex max-w-44 shrink-0 items-center gap-1.5 rounded-full bg-success/10 px-2 py-0.5 text-ui-xs font-medium text-success"
            title={intl.formatMessage(
              { id: "quickEntry.localModelTooltip" },
              {
                model: loadedModelSize
                  ? `${loadedLocalModel.name} (${loadedModelSize})`
                  : loadedLocalModel.name,
              },
            )}
            data-testid="quick-entry-local-model"
          >
            <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden="true" />
            <span className="truncate">{loadedLocalModel.name}</span>
          </span>
        ) : null}
        {waitingCount > 0 && openWaiting ? (
          <button
            type="button"
            onClick={openWaiting}
            title={
              statusContext?.firstWaitingTitle
                ? intl.formatMessage(
                    { id: "quickEntry.waitingTooltip" },
                    { title: statusContext.firstWaitingTitle },
                  )
                : intl.formatMessage({ id: "quickEntry.openInOrvlet" })
            }
            data-testid="quick-entry-waiting-badge"
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-interaction-confirmation-surface px-2 py-0.5 text-ui-xs font-medium text-interaction-confirmation-foreground transition-opacity hover:opacity-90 [app-region:no-drag]"
          >
            <span>{intl.formatMessage({ id: "quickEntry.waitingBadge" }, { count: waitingCount })}</span>
          </button>
        ) : null}
      </div>
      {view ? (
        <QuickEntryConversation
          view={view}
          onOpen={() => conversation?.action("open")}
          onNewChat={() => {
            conversation?.action("new");
            requestAnimationFrame(() => fieldRef.current?.focus());
          }}
        />
      ) : null}
      {presetSuggestions.length > 0 ? (
        <ul
          className="max-h-32 shrink-0 overflow-y-auto border-t border-border px-2 py-1 text-ui-sm"
          aria-label={intl.formatMessage({ id: "quickEntry.presets.label" })}
          data-testid="quick-entry-preset-menu"
          role="listbox"
        >
          {presetSuggestions.map((preset) => (
            <li key={preset.command}>
              <button
                type="button"
                role="option"
                aria-selected={activePreset?.command === preset.command}
                className="flex w-full items-baseline gap-2 rounded px-2 py-1 text-left text-foreground hover:bg-surface"
                data-testid="quick-entry-preset"
                data-command={preset.command}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => applyPreset(preset)}
              >
                <span className="font-mono text-ui-sm">/{preset.command}</span>
                <span className="truncate text-foreground-subtle">{quickEntryPresetLabel(preset)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {image ? (
        <div className="flex shrink-0 items-center gap-2 border-t border-border px-4 py-1 text-ui-xs text-foreground-subtle" data-testid="quick-entry-image">
          <ImageIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate" title={image.fileName}>{image.fileName}</span>
          <span>{intl.formatMessage({ id: "quickEntry.image.visionHint" })}</span>
          <button
            type="button"
            className="ml-auto inline-flex items-center gap-1 rounded px-1 hover:text-foreground"
            aria-label={intl.formatMessage({ id: "quickEntry.image.remove" })}
            onClick={() => {
              setImage(null);
              requestAnimationFrame(() => fieldRef.current?.focus());
            }}
          >
            <XIcon className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : null}
      <textarea
        ref={fieldRef}
        value={text}
        maxLength={QUICK_ENTRY_TEXT_MAX_CHARS}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        aria-label={intl.formatMessage({ id: "quickEntry.inputLabel" })}
        placeholder={intl.formatMessage({ id: view ? "quickEntry.replyPlaceholder" : "quickEntry.placeholder" })}
        data-testid="quick-entry-input"
        className={`${view ? "h-16 shrink-0" : "min-h-0 flex-1"} resize-none bg-transparent px-4 py-2 text-ui-lg text-foreground outline-none placeholder:text-foreground-subtlest`}
        spellCheck
        autoFocus
      />
      {dictation.available && isDictationProblem(dictation.state.phase) ? (
        <DictationProblemNotice dictation={dictation} className="shrink-0 border-t border-border px-4 py-2" />
      ) : null}
      <div className="flex h-9 shrink-0 items-center justify-end gap-4 border-t border-border px-4 text-ui-xs text-foreground-subtle">
        {activePreset ? (
          <span className="mr-auto inline-flex min-w-0 items-center gap-1.5 text-foreground" data-testid="quick-entry-preset-active">
            <span className="truncate">{quickEntryPresetLabel(activePreset)}</span>
          </span>
        ) : null}
        {dictation.available ? (
          <span className={`${activePreset ? "" : "mr-auto"} inline-flex items-center gap-1.5`}>
            {/* The panel renders outside the app shell, which provides tooltips elsewhere. */}
            <TooltipProvider>
              <DictationButton
                dictation={dictation}
                shortcutLabel={toggleLabel}
                showProblemPopover={false}
                testId="quick-entry-dictation"
              />
            </TooltipProvider>
            {dictation.state.phase === "listening" ? "Listening… Esc cancels" : null}
            {dictation.state.phase === "processing" ? "Finishing…" : null}
          </span>
        ) : null}
        <span className="inline-flex items-center gap-1.5">
          <Kbd>{"\u21A9\uFE0E"}</Kbd>
          {intl.formatMessage({ id: !conversation ? "quickEntry.hintStart" : view ? "quickEntry.hintSend" : "quickEntry.hintAsk" })}
        </span>
        {conversation ? (
          <span className="inline-flex items-center gap-1.5">
            <Kbd>{isMac ? "\u2318\u21A9\uFE0E" : "Ctrl+\u21A9\uFE0E"}</Kbd>
            {intl.formatMessage({ id: "quickEntry.hintOpen" })}
          </span>
        ) : null}
        <span className="inline-flex items-center gap-1.5">
          <Kbd>{isMac ? "\u21E7\u21A9\uFE0E" : "Shift+\u21A9\uFE0E"}</Kbd>
          {intl.formatMessage({ id: "quickEntry.hintNewLine" })}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Kbd>esc</Kbd>
          {intl.formatMessage({ id: "quickEntry.hintClose" })}
        </span>
      </div>
    </main>
  );
}
