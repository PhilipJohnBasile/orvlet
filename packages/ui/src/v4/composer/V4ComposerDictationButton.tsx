/**
 * Composer mic button (specs/voice-input.md): on-device dictation into this composer's editor at
 * the cursor. Rendered on Apple desktops whose platform exposes voice input; the shortcuts reach
 * it through the dictation shortcut registry when this composer has (or last had) focus.
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, type MutableRefObject } from "react";
import { useDictation } from "@/hooks/useDictation.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";
import { createLexicalDictationTarget } from "@/lib/dictationLexical.js";
import { setDictationBindings } from "@/lib/dictationShortcuts.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import type { LexicalChatInputHandle } from "@/LexicalChatInput.js";
import { formatShortcutBindingLabel } from "@/shortcuts/label.js";
import { useEffectiveShortcutBindings } from "@/shortcuts/useShortcutBindings.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { DictationButton } from "@/voice/DictationControls.js";
import {
  setActiveDictationViewTask,
  type ContinuousDictationOrigin,
} from "@/voice/continuousDictationStore.js";

function V4ComposerDictationButtonImpl({
  inputApiRef,
  disabled,
  taskId,
  workspaceKey,
  showLabel,
}: {
  inputApiRef: MutableRefObject<LexicalChatInputHandle | null>;
  disabled?: boolean;
  taskId?: string | null;
  workspaceKey?: string;
  showLabel?: boolean;
}) {
  const platform = useOptionalPlatform();
  if (!platform?.startVoiceDictation || !isAppleKeyboardPlatform()) return null;
  return (
    <DictationMounted
      inputApiRef={inputApiRef}
      disabled={disabled}
      taskId={taskId}
      workspaceKey={workspaceKey}
      showLabel={showLabel}
    />
  );
}

function DictationMounted({
  inputApiRef,
  disabled,
  taskId,
  workspaceKey,
  showLabel,
}: {
  inputApiRef: MutableRefObject<LexicalChatInputHandle | null>;
  disabled?: boolean;
  taskId?: string | null;
  workspaceKey?: string;
  showLabel?: boolean;
}) {
  const platform = useOptionalPlatform();
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const containerRef = useRef<HTMLElement | null>(null);
  const effective = useEffectiveShortcutBindings();
  const toggleBindings = effective.toggleDictation;
  const pushToTalkBindings = effective.pushToTalkDictation;

  useEffect(() => {
    setActiveDictationViewTask(taskId ?? null);
  }, [taskId]);

  useLayoutEffect(() => {
    containerRef.current = anchorRef.current?.closest<HTMLElement>(".chat-composer-region") ?? null;
  });
  useLayoutEffect(() => {
    setDictationBindings({ toggle: toggleBindings ?? [], pushToTalk: pushToTalkBindings ?? [] });
  }, [pushToTalkBindings, toggleBindings]);

  const target = useMemo(
    () => createLexicalDictationTarget(() => inputApiRef.current?.getLexicalEditor?.() ?? null),
    [inputApiRef],
  );
  const originTarget = useMemo<ContinuousDictationOrigin | undefined>(
    () =>
      taskId
        ? { kind: "task", taskId, ...(workspaceKey ? { workspaceKey } : {}) }
        : undefined,
    [taskId, workspaceKey],
  );
  const dictation = useDictation({
    platform,
    target,
    containerRef,
    originTarget,
    preserveOnUnmount: Boolean(taskId),
  });
  const first = toggleBindings?.[0];

  return (
    <span ref={anchorRef} className="inline-flex">
      <DictationButton
        dictation={dictation}
        disabled={disabled}
        showLabel={showLabel}
        testId="v4-composer-dictation"
        shortcutLabel={first ? formatShortcutBindingLabel(first) : undefined}
        onOpenVoiceSettings={() => {
          dictation.dismiss();
          setPendingSettingsSectionIntent("voice");
          openSettingsTab?.();
        }}
      />
    </span>
  );
}

export const V4ComposerDictationButton = memo(V4ComposerDictationButtonImpl);
