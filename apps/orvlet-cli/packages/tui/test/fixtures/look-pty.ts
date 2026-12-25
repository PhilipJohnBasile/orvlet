// Invoked only by scripts/verify-tui-look-pty.mjs with disposable paths (specs/tui-retro-look.md).
// Real TUI renderer and stdin; prompt submission is a fixture that never finishes, so the busy
// spinner can be captured. No CLI runtime, provider, task store or clipboard is connected.
import { runTui } from "../../src/tui.tsx";

const [look, theme] = process.argv.slice(2);
if (look !== "retro" && look !== "classic" && look !== "plain") throw new Error("A look is required.");
const code = await runTui({
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  noColor: false,
  look,
  theme: theme === "light" ? "light" : "dark",
  workspaceDirectory: "/fixture/workspace",
  version: "0.0.0-fixture",
  initialMode: "build",
  initialModel: "fixture/model-a",
  initialThoughtLevel: "medium",
  preferences: { notifications: { method: "off", when: "always" } },
  terminalEnv: {
    ...(process.env.TERM ? { TERM: process.env.TERM } : {}),
    ...(process.env.COLORTERM ? { COLORTERM: process.env.COLORTERM } : {}),
    ...(process.env.NO_COLOR ? { NO_COLOR: process.env.NO_COLOR } : {}),
  },
  submitPrompt: async (_prompt, options) =>
    await new Promise((resolve) =>
      options.abortSignal.addEventListener("abort", () => resolve({ response: "PTY fixture interrupted." }), { once: true }),
    ),
});
process.exit(code);
