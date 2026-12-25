// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/** The three ways to send the current draft while a reply streams. */
export type StreamingSendAction = "steer" | "queue" | "interrupt";

export interface StreamingSendOption {
  action: StreamingSendAction;
  label: string;
  /** One-line meaning shown under the label in the chevron menu. */
  meaning: string;
  /** How the existing composer submit pipeline is asked to deliver the draft. */
  delivery: "guide" | "queue" | "startNow";
  /** Stop the running turn first, then send. */
  stopFirst: boolean;
}

export const STREAMING_SEND_OPTIONS: readonly StreamingSendOption[] = [
  {
    action: "steer",
    label: "Steer",
    meaning: "Add this to the current turn without stopping it.",
    delivery: "guide",
    stopFirst: false,
  },
  {
    action: "queue",
    label: "Queue",
    meaning: "Send this after the current turn finishes.",
    delivery: "queue",
    stopFirst: false,
  },
  {
    action: "interrupt",
    label: "Interrupt",
    meaning: "Stop the current turn and send this now.",
    delivery: "startNow",
    stopFirst: true,
  },
];

export interface SendButtonModel {
  primaryLabel: string;
  primary: StreamingSendOption | null;
  menu: readonly StreamingSendOption[];
}

/** While streaming the primary button reads Steer and the menu lists all three; otherwise it is a plain Send. */
export function buildSendButtonModel(streaming: boolean): SendButtonModel {
  if (!streaming) return { primaryLabel: "Send", primary: null, menu: [] };
  return {
    primaryLabel: STREAMING_SEND_OPTIONS[0]!.label,
    primary: STREAMING_SEND_OPTIONS[0]!,
    menu: STREAMING_SEND_OPTIONS,
  };
}

/** Choosing a menu item acts on the current draft once; it does not change a sticky mode. */
export function applySendOption<M extends string>(
  stickyMode: M,
  _chosen: StreamingSendAction,
): { stickyMode: M } {
  return { stickyMode };
}
