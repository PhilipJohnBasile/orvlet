/**
 * Command blocks of one xterm instance (specs/terminal-workbench.md, "Command blocks"): OSC 133/633
 * marks from the shell integration become blocks anchored to xterm markers. Everything a program
 * prints is untrusted: a `633;E` command line counts as the shell's only with the terminal's nonce,
 * and marks out of order are ignored.
 */
import type { IDisposable, IMarker, Terminal as XTerm } from "@xterm/xterm";
import {
  blockStatusForExitCode,
  type CommandBlockStatus,
} from "@orvlet/shared";
import { parseShellIntegrationMark } from "@orvlet/shared/terminal-shell-integration";
import { TERMINAL_SCROLLBACK_MAX_LINES } from "./scrollbackBudget.js";

export const TERMINAL_MAX_BLOCKS = 500;
export const TERMINAL_SCROLLBACK_LINES = TERMINAL_SCROLLBACK_MAX_LINES;

export interface TrackedBlock {
  id: string;
  command: string;
  /** The command line came from the shell's own mark (with the nonce), not from the screen. */
  commandVerified: boolean;
  cwd?: string;
  startedAt: number;
  endedAt?: number;
  exitCode: number | null;
  status: CommandBlockStatus;
  promptMarker: IMarker;
  outputMarker: IMarker;
  endMarker?: IMarker;
  bookmarkId?: string;
}

interface PendingPrompt {
  promptMarker: IMarker;
  inputMarker?: IMarker;
  inputX: number;
  command?: string;
  commandVerified: boolean;
}

type Listener = () => void;

let nextBlockId = 0;

function lineText(term: XTerm, line: number): string {
  return term.buffer.active.getLine(line)?.translateToString(true) ?? "";
}

/** Text of buffer lines [from, to], joining wrapped lines, trailing empty lines removed. */
export function readBufferLines(term: XTerm, from: number, to: number): string {
  const buffer = term.buffer.active;
  const lines: string[] = [];
  for (let index = Math.max(0, from); index <= to && index < buffer.length; index += 1) {
    const line = buffer.getLine(index);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  return lines.join("\n");
}

export class TerminalBlockTracker {
  private readonly list: TrackedBlock[] = [];
  private pending: PendingPrompt | null = null;
  private running: TrackedBlock | null = null;
  private cwd: string | undefined;
  private readonly listeners = new Set<Listener>();
  private readonly finishListeners = new Set<(block: TrackedBlock) => void>();
  private readonly disposables: IDisposable[] = [];
  private selectedId: string | null = null;
  private integrated = false;

  constructor(
    private readonly term: XTerm,
    private nonce: string | null = null,
  ) {
    this.disposables.push(
      term.parser.registerOscHandler(133, (payload) => {
        this.handle(133, payload);
        return true;
      }),
      term.parser.registerOscHandler(633, (payload) => {
        this.handle(633, payload);
        return true;
      }),
    );
  }

  /** The nonce the shell's own command-line marks carry (from the terminal create result). */
  setNonce(nonce: string | null): void {
    this.nonce = nonce;
  }

  /** Whether the shell has printed any integration mark. */
  get hasIntegration(): boolean {
    return this.integrated;
  }

  blocks(): readonly TrackedBlock[] {
    return this.list;
  }

  get selectedBlockId(): string | null {
    return this.selectedId;
  }

  onDidChange(listener: Listener): IDisposable {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  onDidFinishBlock(listener: (block: TrackedBlock) => void): IDisposable {
    this.finishListeners.add(listener);
    return { dispose: () => this.finishListeners.delete(listener) };
  }

  private changed(): void {
    for (const listener of Array.from(this.listeners)) listener();
  }

  private marker(): IMarker | undefined {
    return this.term.registerMarker(0);
  }

  private handle(ident: 133 | 633, payload: string): void {
    const mark = parseShellIntegrationMark(ident, payload);
    if (!mark) return;
    // With a nonce, only the shell's own marks count: a program printing marks (at the prompt or
    // while it runs) cannot create, split, name or end a block.
    if (this.nonce !== null && mark.nonce !== this.nonce) return;
    this.integrated = true;
    // While a command runs, only its end (and a folder change) is accepted.
    if (this.running && mark.kind !== "commandFinished" && mark.kind !== "cwd") return;
    switch (mark.kind) {
      case "cwd":
        this.cwd = mark.cwd.slice(0, 4096);
        return;
      case "promptStart": {
        if (this.running) this.finish(this.running, null, "interrupted");
        const promptMarker = this.marker();
        this.pending = promptMarker ? { promptMarker, inputX: 0, commandVerified: false } : null;
        return;
      }
      case "promptEnd": {
        if (!this.pending) return;
        this.pending.inputMarker = this.marker();
        this.pending.inputX = this.term.buffer.active.cursorX;
        return;
      }
      case "commandLine": {
        if (!this.pending) return;
        const verified = this.nonce !== null && mark.nonce === this.nonce;
        // An unverified line never replaces one the shell reported itself.
        if (this.pending.commandVerified && !verified) return;
        this.pending.command = mark.commandLine.slice(0, 16_384);
        this.pending.commandVerified = verified;
        return;
      }
      case "commandStart": {
        const pending = this.pending;
        this.pending = null;
        if (!pending) return;
        const outputMarker = this.marker();
        if (!outputMarker) return;
        const command = pending.command ?? this.screenCommand(pending, outputMarker);
        const block: TrackedBlock = {
          id: `blk-${++nextBlockId}`,
          command: command.trim(),
          commandVerified: pending.command !== undefined && pending.commandVerified,
          ...(this.cwd ? { cwd: this.cwd } : {}),
          startedAt: Date.now(),
          exitCode: null,
          status: "running",
          promptMarker: pending.promptMarker,
          outputMarker,
        };
        pending.inputMarker?.dispose();
        this.running = block;
        this.list.push(block);
        pending.promptMarker.onDispose(() => this.drop(block));
        this.trim();
        this.changed();
        return;
      }
      case "commandFinished": {
        const block = this.running;
        if (!block) return;
        this.finish(block, mark.exitCode, blockStatusForExitCode(mark.exitCode));
        return;
      }
    }
  }

  /** The command typed after the prompt, read from the screen (a program could have drawn it). */
  private screenCommand(pending: PendingPrompt, outputMarker: IMarker): string {
    const start = pending.inputMarker?.line ?? pending.promptMarker.line;
    const end = Math.max(start, outputMarker.line - 1);
    const text = readBufferLines(this.term, start, end);
    const firstLine = lineText(this.term, start);
    const offset = pending.inputMarker ? Math.min(pending.inputX, firstLine.length) : 0;
    return text.slice(offset).replace(/\n/g, " ");
  }

  private finish(block: TrackedBlock, exitCode: number | null, status: Exclude<CommandBlockStatus, "running">): void {
    block.exitCode = exitCode;
    block.status = status;
    block.endedAt = Date.now();
    block.endMarker = this.marker();
    if (this.running === block) this.running = null;
    this.changed();
    for (const listener of Array.from(this.finishListeners)) listener(block);
  }

  private drop(block: TrackedBlock): void {
    const index = this.list.indexOf(block);
    if (index < 0) return;
    this.list.splice(index, 1);
    if (this.running === block) this.running = null;
    if (this.selectedId === block.id) this.selectedId = null;
    block.outputMarker.dispose();
    block.endMarker?.dispose();
    this.changed();
  }

  private trim(): void {
    while (this.list.length > TERMINAL_MAX_BLOCKS) {
      const oldest = this.list[0]!;
      oldest.promptMarker.dispose();
      if (this.list[0] === oldest) this.drop(oldest);
    }
  }

  /** The output of a block as plain text (what is still in the scrollback). */
  getOutput(block: TrackedBlock): string {
    if (block.outputMarker.line < 0) return "";
    const last =
      block.endMarker && block.endMarker.line >= 0
        ? block.endMarker.line - 1
        : this.term.buffer.active.baseY + this.term.buffer.active.cursorY;
    return readBufferLines(this.term, block.outputMarker.line, last);
  }

  getBlock(id: string): TrackedBlock | undefined {
    return this.list.find((block) => block.id === id);
  }

  /** The block whose prompt, command or output contains buffer line `line`. */
  blockAtLine(line: number): TrackedBlock | undefined {
    for (let index = this.list.length - 1; index >= 0; index -= 1) {
      const block = this.list[index]!;
      if (block.promptMarker.line >= 0 && block.promptMarker.line <= line) {
        const next = this.list[index + 1];
        if (!next || next.promptMarker.line > line) return block;
      }
    }
    return undefined;
  }

  setBookmark(id: string, bookmarkId: string | undefined): void {
    const block = this.getBlock(id);
    if (!block) return;
    block.bookmarkId = bookmarkId;
    this.changed();
  }

  select(id: string | null): void {
    if (this.selectedId === id) return;
    this.selectedId = id;
    this.changed();
  }

  /**
   * The next block above or below the selected one (or the viewport), optionally bookmarked
   * only; selects it and scrolls its prompt into view. Returns false when there is none.
   */
  jump(direction: "previous" | "next", options: { bookmarkedOnly?: boolean } = {}): boolean {
    const candidates = this.list.filter((block) => block.promptMarker.line >= 0 && (!options.bookmarkedOnly || block.bookmarkId));
    if (candidates.length === 0) return false;
    const selected = this.selectedId ? this.getBlock(this.selectedId) : undefined;
    const anchor = selected ? selected.promptMarker.line : direction === "previous" ? Number.POSITIVE_INFINITY : this.term.buffer.active.viewportY - 1;
    const target =
      direction === "previous"
        ? [...candidates].reverse().find((block) => block.promptMarker.line < anchor)
        : candidates.find((block) => block.promptMarker.line > anchor);
    if (!target) return false;
    this.selectedId = target.id;
    this.term.scrollToLine(Math.max(0, target.promptMarker.line));
    this.changed();
    return true;
  }

  dispose(): void {
    for (const disposable of this.disposables) disposable.dispose();
    this.listeners.clear();
    this.finishListeners.clear();
  }
}
