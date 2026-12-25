import { runTui } from "../../../tui/src/tui.tsx";

const workspaceDirectory = process.env.ORVLET_FIXTURE_WORKSPACE;
if (!workspaceDirectory) throw new Error("Disposable fixture workspace is required.");
const speed = Number(process.env.ORVLET_FIXTURE_SCROLL_SPEED ?? "1");
const code = await runTui({
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  noColor: false,
  theme: "dark",
  workspaceDirectory,
  initialMode: "build",
  initialModel: "fixture/model",
  preferences: { scrollSpeed: speed },
  initialResult: {
    response: "",
    restoredMessages: Array.from({ length: 200 }, (_, index) => ({
      role: "agent" as const,
      content: `SCROLLROW ${String(index + 1).padStart(3, "0")}`,
    })),
  },
  submitPrompt: async () => ({ response: "Fixture submitted." }),
});
process.exit(code);
