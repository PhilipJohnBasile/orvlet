// Ambient footer pet (specs/tui-v508-terminal-additions.md, "Ambient pet in the footer"): built-in
// sprites (original art), the state it shows, and the footer row. The CLI validates custom sprites;
// this module only draws frames it is given.
import {
  parseTuiPetFrame,
  type TuiPetFrame,
  type TuiPetPreference,
  type TuiPetSprite,
  type TuiPetState,
} from "@orvlet/contracts";
import React, { useEffect, useRef, useState } from "react";
import { palette } from "./app-model.js";

const h = React.createElement as (
  type: React.ElementType | string,
  props?: Record<string, unknown> | null,
  ...children: React.ReactNode[]
) => React.ReactElement;

export const TUI_PET_FRAME_MS = 400;
export const TUI_PET_DONE_MS = 8_000;
export const TUI_PET_MIN_COLUMNS = 72;

function frames(...texts: string[]): TuiPetFrame[] {
  return texts.map((text) => {
    const parsed = parseTuiPetFrame(text);
    if ("problem" in parsed) throw new Error(`Built-in pet frame is invalid: ${parsed.problem}`);
    return parsed;
  });
}

/** Built-in sprites. Original art made for Orvlet; one line, at most 16 columns. */
export const BUILTIN_TUI_PETS: Readonly<Record<"pip" | "moth", TuiPetSprite>> = {
  pip: {
    name: "Pip",
    frames: {
      idle: frames("[o_o]"),
      running: frames("[o_o] .", "[o_o] ..", "[o_o] ...", "[-_o] ..."),
      input: frames("[o_o]?"),
      done: frames("[^_^]!"),
    },
  },
  moth: {
    name: "Moth",
    frames: {
      idle: frames("-(oo)-"),
      running: frames("\\(oo)/", "-(oo)-", "/(oo)\\", "-(oo)-"),
      input: frames("-(oo)- ?"),
      done: frames("\\(^^)/"),
    },
  },
};

/** The sprite a preference names, or null when the pet is off or a custom sprite is missing. */
export function tuiPetSprite(preference: TuiPetPreference | undefined): TuiPetSprite | null {
  if (!preference || preference.name === "off") return null;
  if (preference.name === "custom") return preference.sprite ?? null;
  return BUILTIN_TUI_PETS[preference.name];
}

export function tuiPetState(input: { busy: boolean; waitingForUser: boolean; doneUntilMs: number; nowMs: number }): TuiPetState {
  if (input.waitingForUser) return "input";
  if (input.busy) return "running";
  return input.nowMs < input.doneUntilMs ? "done" : "idle";
}

/** The frame to draw; reduced motion always shows a state's first frame. */
export function tuiPetFrame(sprite: TuiPetSprite, state: TuiPetState, tick: number, reducedMotion: boolean): TuiPetFrame {
  const list = sprite.frames[state] ?? sprite.frames.idle;
  if (reducedMotion || state !== "running") return list[0]!;
  return list[tick % list.length]!;
}

/** Owns only the animation tick and the "done" window; state comes from the app. */
export function FooterPet({
  busy,
  hidden,
  preference,
  reducedMotion,
  terminalWidth,
  waitingForUser,
}: {
  busy: boolean;
  hidden: boolean;
  preference: TuiPetPreference | undefined;
  reducedMotion: boolean;
  terminalWidth: number;
  waitingForUser: boolean;
}): React.ReactElement | null {
  const sprite = tuiPetSprite(preference);
  const [tick, setTick] = useState(0);
  const [doneUntilMs, setDoneUntilMs] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy) {
      const until = Date.now() + TUI_PET_DONE_MS;
      setDoneUntilMs(until);
      setNowMs(Date.now());
      const timer = setTimeout(() => setNowMs(Date.now()), TUI_PET_DONE_MS + 10);
      wasBusy.current = busy;
      return () => clearTimeout(timer);
    }
    wasBusy.current = busy;
    return undefined;
  }, [busy]);
  const state = tuiPetState({ busy, waitingForUser, doneUntilMs, nowMs });
  const animate = Boolean(sprite) && !hidden && state === "running" && !reducedMotion;
  useEffect(() => {
    if (!animate) return undefined;
    const timer = setInterval(() => setTick((value) => value + 1), TUI_PET_FRAME_MS);
    return () => clearInterval(timer);
  }, [animate]);
  if (!sprite || hidden || terminalWidth < TUI_PET_MIN_COLUMNS) return null;
  const frame = tuiPetFrame(sprite, state, tick, reducedMotion);
  return h(
    "box",
    {
      id: "footer-pet",
      style: { flexDirection: "column", alignItems: "flex-end", flexShrink: 0, width: "100%" },
    },
    ...frame.map((line, lineIndex) =>
      h(
        "box",
        { key: `pet-line-${lineIndex}`, style: { flexDirection: "row", flexShrink: 0 } },
        ...line.map((segment, segmentIndex) =>
          h(
            "text",
            { key: `pet-${lineIndex}-${segmentIndex}`, style: { fg: segment.color ?? palette.accent } },
            segment.text,
          ),
        ),
      ),
    ),
  );
}
