// Raw scrollback (specs/tui-v508-terminal-additions.md, "Raw scrollback mode"): the exact text of
// each message printed into the terminal's own scrollback, above a footer that keeps the composer,
// with mouse reporting off so the terminal's own selection copies it. Presentation only; messages
// are unchanged.
import { useRenderer } from "@mbears/opentui-react";
import React, { useEffect, useRef } from "react";
import { imageBlocks } from "./app-image-preview.js";
import type { Message } from "./app-model.js";
import type { TuiTerminalEnv } from "./app-notifications.js";
import { detectTerminalGraphics, type TerminalGraphics } from "./terminal-graphics.js";

const ROLE_LABELS: Readonly<Record<string, string>> = {
  agent: "Orvlet",
  system: "System",
  user: "You",
};

/** The one line the transcript pane shows while the transcript is in the terminal's scrollback. */
export const RAW_SCROLLBACK_PANE_TEXT = "Raw scrollback: the transcript is printed above as plain text.";

/** The plain lines a message renders as in raw mode (exported for tests). */
export function rawMessageText(message: Message): { label: string; body: string } | null {
  if (message.role === "timeline") return null;
  const label = ROLE_LABELS[message.role] ?? message.role;
  const parts = message.parts ?? [];
  if (parts.length === 0) return { label, body: message.content };
  const lines: string[] = [];
  for (const part of parts) {
    if (part.type === "text") lines.push(part.text);
    else if (part.type === "tool") lines.push(`Tool ${part.toolName}: ${part.status}`);
  }
  return { label, body: lines.join("\n") };
}

/**
 * Text safe to write to a terminal: CRLF becomes LF; other C0 controls except tab and newline,
 * DEL and C1 controls become U+FFFD, so model text cannot send escape sequences.
 */
export function sanitizeRawTerminalText(text: string): string {
  // eslint-disable-next-line no-control-regex -- the control characters are what this removes.
  return text.replace(/\r\n/gu, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "�");
}

/**
 * One message as written to the scrollback: label line, body, blank line, `\n` line ends (the
 * terminal's output processing adds the carriage return). Not `\r\n`: OpenTUI measures a captured
 * row by the text after its last `\r`, so a CR before the newline would make a long row count as
 * one terminal row and the footer would then paint over its wrapped rows.
 */
export function rawScrollbackBlock(message: Message, graphics: TerminalGraphics = "none"): string | null {
  const text = rawMessageText(message);
  if (!text) return null;
  const lines = [text.label, ...sanitizeRawTerminalText(text.body).split("\n"), ""];
  const images = imageBlocks(message.images, graphics);
  return lines.slice(0, -1).map((line) => `${line}\n`).join("") + images + "\n";
}

/**
 * Remembers which messages were written so each complete message is written once, in order
 * (exported for tests). A streaming message holds back the messages after it.
 */
export class RawScrollbackLog {
  private written: Message[] = [];

  constructor(private readonly graphics: TerminalGraphics = "none") {}

  /** The text to write for `messages` now; "" when nothing new is complete. */
  next(messages: readonly Message[]): string {
    const isPrefix = this.written.length <= messages.length && this.written.every((message, index) => sameMessage(message, messages[index]));
    if (!isPrefix) this.written = [];
    let text = "";
    for (let index = this.written.length; index < messages.length; index += 1) {
      const message = messages[index]!;
      if (message.streaming) break;
      text += rawScrollbackBlock(message, this.graphics) ?? "";
      this.written.push(message);
    }
    return text;
  }
}

function sameMessage(a: Message, b: Message | undefined): boolean {
  if (!b) return false;
  if (a === b) return true;
  if (a.id !== undefined || b.id !== undefined) return a.id === b.id && a.role === b.role;
  return a.role === b.role && a.content === b.content;
}

/** The footer height in raw mode: 18 rows, or the terminal height less 6 if smaller; at least 8, at most the terminal. */
export function rawFooterHeight(terminalHeight: number): number {
  return Math.max(1, Math.min(18, Math.max(8, terminalHeight - 6), terminalHeight));
}

type RawScrollbackRenderer = {
  screenMode: string;
  footerHeight: number | "auto";
  externalOutputMode: string;
  terminalHeight: number;
  stdout?: { write: (text: string) => unknown };
};

/**
 * While raw mode is on: the main screen with a footer, the renderer's stdout captured, and each
 * complete message written into the terminal's scrollback. Off: the screen mode it had before
 * (the alternate screen in the real TUI).
 */
export function useRawScrollback(raw: boolean, messages: readonly Message[], options?: { terminalEnv?: TuiTerminalEnv; stdout?: { isTTY?: boolean }; queriedTerminalGraphics?: TerminalGraphics }): void {
  const graphics = detectTerminalGraphics({
    env: options?.terminalEnv ?? {},
    isTTY: Boolean(options?.stdout?.isTTY),
    ...(options?.queriedTerminalGraphics ? { queried: options.queriedTerminalGraphics } : {}),
  });
  const renderer = useRenderer() as unknown as RawScrollbackRenderer | null;
  const logRef = useRef<RawScrollbackLog | null>(null);
  logRef.current ??= new RawScrollbackLog(graphics);
  const activeRef = useRef(false);

  useEffect(() => {
    if (!renderer || !raw) return undefined;
    const previousScreenMode = renderer.screenMode;
    const previousOutputMode = renderer.externalOutputMode;
    try {
      renderer.footerHeight = rawFooterHeight(renderer.terminalHeight);
      renderer.screenMode = "split-footer";
      renderer.externalOutputMode = "capture-stdout";
      activeRef.current = true;
    } catch {
      activeRef.current = false;
    }
    return () => {
      if (!activeRef.current) return;
      activeRef.current = false;
      try {
        renderer.externalOutputMode = previousOutputMode;
        renderer.screenMode = previousScreenMode;
      } catch {
        // The renderer flushes captured output before it leaves the footer; nothing else to undo.
      }
    };
  }, [raw, renderer]);

  useEffect(() => {
    if (!renderer || !raw || !activeRef.current) return;
    const text = logRef.current!.next(messages);
    if (text) renderer.stdout?.write(text);
  });
}

/** Turns the renderer's mouse reporting off while raw mode is on, and back on after. */
export function useRawMouseMode(raw: boolean): void {
  const renderer = useRenderer() as { useMouse?: boolean } | null;
  useEffect(() => {
    if (!renderer || !raw) return undefined;
    const previous = renderer.useMouse ?? true;
    renderer.useMouse = false;
    return () => {
      renderer.useMouse = previous;
    };
  }, [raw, renderer]);
}
