// specs/tui.md: the CLI owns terminal title bytes and the lifetime of the saved title.
// OSC title support alone is insufficient: we must be able to restore the user's title.
type TitleOutput = Pick<NodeJS.WriteStream, "isTTY" | "write">;
const SAVE_WINDOW_TITLE = "\u001b[22;2t";
const RESTORE_WINDOW_TITLE = "\u001b[23;2t";
const TITLE_LIMIT = 160;

export function supportsTuiTerminalTitle(output: TitleOutput, env: NodeJS.ProcessEnv): boolean {
  if (
    !output.isTTY ||
    env.TERM === "dumb" ||
    env.TMUX ||
    env.STY ||
    /^(?:screen|tmux)(?:-|$)/u.test(env.TERM ?? "")
  ) {
    return false;
  }
  return (
    env.TERM_PROGRAM === "iTerm.app" ||
    env.TERM_PROGRAM === "kitty" ||
    env.TERM === "xterm-kitty" ||
    /^XTerm\(\d+\)$/u.test(env.XTERM_VERSION ?? "")
  );
}

export function sanitizeTuiTerminalTitle(title: string): string {
  return Array.from(
    title
      .replace(/[\p{Cc}\p{Cf}]/gu, "")
      .replace(/\s+/gu, " ")
      .trim(),
  )
    .slice(0, TITLE_LIMIT)
    .join("");
}

export function createTuiTerminalTitleSession(output: TitleOutput, env: NodeJS.ProcessEnv) {
  const supported = supportsTuiTerminalTitle(output, env);
  let saved = false;
  let disposed = false;
  let previous: string | undefined;
  const restore = () => {
    if (!saved) return;
    saved = false;
    previous = undefined;
    output.write(RESTORE_WINDOW_TITLE);
  };
  return {
    supported,
    update(title: string | undefined): void {
      if (!supported || disposed) return;
      const clean = title === undefined ? undefined : sanitizeTuiTerminalTitle(title);
      if (!clean) {
        restore();
        return;
      }
      if (clean === previous) return;
      if (!saved) {
        output.write(SAVE_WINDOW_TITLE);
        saved = true;
      }
      output.write(`\u001b]2;${clean}\u001b\\`);
      previous = clean;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      restore();
    },
  };
}
