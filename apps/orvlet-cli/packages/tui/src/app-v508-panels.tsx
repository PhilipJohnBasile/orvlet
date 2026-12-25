// Panels for specs/tui-v508-terminal-additions.md: the prompt-history search bar and the leader hint
// panel. Display only; state lives in app-v508-controls.ts.
import React from "react";
import { palette } from "./app-model.js";
import { truncateDisplay } from "./app-terminal-width.js";
import type { TuiHistorySearchController, TuiLeaderOverlayController } from "./app-v508-controls.js";
import type { TuiPetPreference } from "@orvlet/contracts";
import { FooterPet } from "./app-pet.js";
import { useRawMouseMode } from "./app-raw-transcript.js";
import { TranscriptSearchBar } from "./app-transcript-search-bar.js";
import type { TranscriptSearchController } from "./app-transcript-search.js";
import { activeTuiFrameStyle } from "./theme/index.js";
import type { TuiWarningsController } from "./app-warnings-controller.js";
import { WarningsPanel } from "./app-warnings-panel.js";

/** What AppView draws for specs/tui-v508-terminal-additions.md. */
export interface TuiV508View {
  historySearch: TuiHistorySearchController;
  leader: TuiLeaderOverlayController;
  warnings: TuiWarningsController;
  raw: boolean;
  pet: TuiPetPreference;
  reducedMotion: boolean;
  /** An approval, question or selection waits for the user. */
  waitingForUser: boolean;
}

/** The transcript search bar, the history search bar and the leader panel; also raw mouse mode. */
export function V508Overlays({
  view,
  contentWidth,
  transcriptSearch,
}: {
  view?: TuiV508View;
  contentWidth: number;
  transcriptSearch?: TranscriptSearchController;
}): React.ReactElement | null {
  useRawMouseMode(view?.raw ?? false);
  return h(
    React.Fragment,
    null,
    transcriptSearch?.state ? h(TranscriptSearchBar, { search: transcriptSearch }) : null,
    view ? h(HistorySearchBar, { search: view.historySearch, contentWidth }) : null,
    view ? h(LeaderPanel, { leader: view.leader }) : null,
    view ? h(WarningsPanel, { warnings: view.warnings, contentWidth }) : null,
  );
}

export function V508FooterPet({ view, busy, terminalWidth }: { view?: TuiV508View; busy: boolean; terminalWidth: number }): React.ReactElement | null {
  if (!view) return null;
  return h(FooterPet, {
    busy,
    hidden: view.raw,
    preference: view.pet,
    reducedMotion: view.reducedMotion,
    terminalWidth,
    waitingForUser: view.waitingForUser,
  });
}

const h = React.createElement as (
  type: React.ElementType | string,
  props?: Record<string, unknown> | null,
  ...children: React.ReactNode[]
) => React.ReactElement;

const VISIBLE_MATCHES = 5;

export function historySearchSummary(search: TuiHistorySearchController): string {
  const state = search.state;
  if (!state) return "";
  if (state.matches.length === 0) return state.query.trim() ? "No matches" : "No earlier prompts";
  return `${state.index + 1} of ${state.matches.length}`;
}

export function HistorySearchBar({
  search,
  contentWidth,
}: {
  search: TuiHistorySearchController;
  contentWidth: number;
}): React.ReactElement | null {
  const state = search.state;
  if (!state) return null;
  const width = Math.max(10, contentWidth - 6);
  const start = Math.max(0, Math.min(state.index - 2, state.matches.length - VISIBLE_MATCHES));
  const visible = state.matches.slice(start, start + VISIBLE_MATCHES);
  return h(
    "box",
    {
      id: "history-search",
      title: " Search prompt history ",
      style: {
        border: true,
        ...activeTuiFrameStyle(),
        borderColor: palette.accent,
        flexDirection: "column",
        flexShrink: 0,
        paddingLeft: 1,
        paddingRight: 1,
      },
    },
    h("text", { style: { fg: palette.text } }, `history: ${state.query}▏  ${historySearchSummary(search)}`),
    ...visible.map((match, offset) => {
      const selected = start + offset === state.index;
      return h(
        "text",
        { key: `history-${start + offset}`, style: { fg: selected ? palette.accent : palette.muted } },
        `${selected ? "> " : "  "}${truncateDisplay(match.text.replace(/\s+/gu, " "), width)}`,
      );
    }),
    h("text", { style: { fg: palette.muted } }, "Up or Ctrl+R: older · Down: newer · Enter inserts · Esc cancels"),
  );
}

export function LeaderPanel({ leader }: { leader: TuiLeaderOverlayController }): React.ReactElement | null {
  if (!leader.open || !leader.leader) return null;
  return h(
    "box",
    {
      id: "leader-panel",
      title: ` Leader ${leader.leader.keyText} `,
      style: {
        border: true,
        ...activeTuiFrameStyle(),
        borderColor: palette.accent,
        flexDirection: "column",
        flexShrink: 0,
        paddingLeft: 1,
        paddingRight: 1,
      },
    },
    ...leader.leader.bindings.map((binding) =>
      h("text", { key: `leader-${binding.key}`, style: { fg: palette.text } }, `${binding.key}  ${binding.label}`),
    ),
    h(
      "text",
      { style: { fg: leader.message ? palette.warning : palette.muted } },
      leader.message ?? "Press a key, or Esc to close.",
    ),
  );
}
