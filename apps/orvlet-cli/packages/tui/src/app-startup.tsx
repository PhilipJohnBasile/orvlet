import { useKeyboard } from "@mbears/opentui-react";
import { getOrvletCopy } from "@orvlet/i18n";
import React from "react";
import { SizedEmptyTranscriptLogo } from "./app-empty-transcript.js";
import { palette } from "./app-model.js";
import type { TuiOptions } from "./types.js";

const h = React.createElement as (
  type: React.ElementType | string,
  props?: Record<string, unknown> | null,
  ...children: React.ReactNode[]
) => React.ReactElement;

/** Text typed while the TUI starts (specs/tui.md, "Typing while the TUI starts"). */
export interface TuiStartupDraft {
  text: string;
  /** Enter was pressed: submit the draft once the app is ready. */
  queued: boolean;
}

export const EMPTY_TUI_STARTUP_DRAFT: TuiStartupDraft = { text: "", queued: false };

/** The largest startup draft kept; a paste beyond it is cut. */
export const TUI_STARTUP_DRAFT_MAX_CHARS = 20_000;

export interface TuiStartupKey {
  name: string;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  sequence?: string;
}

/** Pure: the startup draft after one key. */
export function applyTuiStartupKey(draft: TuiStartupDraft, key: TuiStartupKey): TuiStartupDraft {
  if (key.name === "backspace" && !key.ctrl && !key.meta) {
    if (draft.queued) return { text: draft.text, queued: false };
    return { text: [...draft.text].slice(0, -1).join(""), queued: false };
  }
  if (key.ctrl && key.name === "u") return EMPTY_TUI_STARTUP_DRAFT;
  if (draft.queued) return draft;
  const isEnter = key.name === "return" || key.name === "enter";
  if ((isEnter && key.shift) || key.name === "linefeed") {
    return { text: `${draft.text}\n`.slice(0, TUI_STARTUP_DRAFT_MAX_CHARS), queued: false };
  }
  if (isEnter) return draft.text.trim() ? { text: draft.text, queued: true } : draft;
  if (key.ctrl || key.meta) return draft;
  const sequence = key.sequence ?? (key.name === "space" ? " " : key.name.length === 1 ? key.name : "");
  const chars = [...sequence];
  if (chars.length === 0 || chars.some((char) => char < " " || char === "\u007f")) return draft;
  return { text: `${draft.text}${sequence}`.slice(0, TUI_STARTUP_DRAFT_MAX_CHARS), queued: false };
}

export function TuiStartupScreen({
  options,
  onExit,
  onDraftChange,
}: {
  options: TuiOptions;
  onExit: (code: number) => void;
  /** Receives every change of the startup draft; the lifecycle hands it to the app. */
  onDraftChange?: (draft: TuiStartupDraft) => void;
}): React.ReactElement {
  const [draft, setDraft] = React.useState<TuiStartupDraft>(EMPTY_TUI_STARTUP_DRAFT);
  const draftRef = React.useRef(draft);
  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") {
      onExit(130);
      return;
    }
    const next = applyTuiStartupKey(draftRef.current, key);
    if (next === draftRef.current) return;
    draftRef.current = next;
    setDraft(next);
    onDraftChange?.(next);
  });
  return h(
    "box",
    { style: { flexDirection: "column", width: "100%", height: "100%", padding: 1 } },
    h(SizedEmptyTranscriptLogo, {}),
    h("text", { style: { fg: palette.muted } }, options.workspaceDirectory),
    h("text", { style: { fg: palette.text } }, getOrvletCopy(options.locale).tui.terminal.starting),
    draft.text
      ? h(
          "box",
          { style: { flexDirection: "column", marginTop: 1 } },
          h("text", { style: { fg: palette.text } }, `> ${draft.text}${draft.queued ? "" : "▏"}`),
          h(
            "text",
            { style: { fg: palette.muted } },
            draft.queued
              ? "Queued: sends when Orvlet is ready. Backspace edits it."
              : "Enter queues this prompt to send when Orvlet is ready.",
          ),
        )
      : h("text", { style: { fg: palette.muted } }, "You can start typing your prompt."),
  );
}
