// specs/tui.md, "Inline image previews": conservative terminal graphics detection.
import type { TuiTerminalEnv } from "./app-notifications.js";

export type TerminalGraphics = "kitty" | "sixel" | "none";

export type TerminalGraphicsInput = {
  env: Readonly<TuiTerminalEnv>;
  isTTY: boolean;
  /** The result of an answered query, which wins over the environment guess. */
  queried?: TerminalGraphics;
};

export const TERMINAL_QUERY_TIMEOUT_MS = 150;
const KITTY_QUERY = "\u001b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\u001b\\";
const DA1_QUERY = "\u001b[c";

export function detectTerminalGraphics(input: TerminalGraphicsInput): TerminalGraphics {
  const { env } = input;
  const term = env.TERM ?? "";
  if (!input.isTTY || term === "dumb" || term === "") return "none";
  if (env.TMUX || env.STY || term.startsWith("screen") || term.startsWith("tmux")) return "none";
  if (input.queried && input.queried !== "none") return input.queried;
  const program = env.TERM_PROGRAM ?? "";
  if (term === "xterm-kitty" || env.KITTY_WINDOW_ID || program === "ghostty" || program === "WezTerm") return "kitty";
  if (program === "iTerm.app" || program === "mintty" || /foot|mlterm|contour/u.test(term)) return "sixel";
  return "none";
}

/** Reads a Kitty OK reply or a DA1 reply that lists attribute 4 (Sixel). */
export function parseGraphicsReply(reply: string): TerminalGraphics {
  if (/\u001b_Gi=31;OK\u001b\\/u.test(reply)) return "kitty";
  const da1 = /\u001b\[\?([\d;]*)c/u.exec(reply);
  if (da1 && (da1[1] ?? "").split(";").includes("4")) return "sixel";
  return "none";
}

export type GraphicsQueryStreams = {
  stdin: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown; off(event: "data", listener: (chunk: Buffer | string) => void): unknown };
  stdout: { write(text: string): unknown };
};

/** Asks the terminal; resolves `none` when it does not answer within the timeout. The caller owns raw mode. */
export function queryTerminalGraphics(streams: GraphicsQueryStreams, timeoutMs = TERMINAL_QUERY_TIMEOUT_MS): Promise<TerminalGraphics> {
  return new Promise((resolve) => {
    let buffer = "";
    const finish = (value: TerminalGraphics) => {
      clearTimeout(timer);
      streams.stdin.off("data", onData);
      resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      if (/\u001b\[\?[\d;]*c/u.test(buffer)) finish(parseGraphicsReply(buffer));
    };
    const timer = setTimeout(() => finish(parseGraphicsReply(buffer)), timeoutMs);
    streams.stdin.on("data", onData);
    streams.stdout.write(KITTY_QUERY + DA1_QUERY);
  });
}
