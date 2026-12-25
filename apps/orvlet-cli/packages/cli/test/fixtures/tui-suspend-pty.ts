import { runTui } from "../../../tui/src/tui.tsx";

const workspaceDirectory = process.env.ORVLET_FIXTURE_WORKSPACE;
if (!workspaceDirectory) throw new Error("Disposable fixture workspace is required.");
process.on("SIGCONT", () => process.stderr.write(""));
const code = await runTui({
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  noColor: false,
  theme: "dark",
  workspaceDirectory,
  initialMode: "build",
  initialModel: "fixture/model",
  initialResult: {
    response: "",
    restoredMessages: [
      { role: "user", content: "Say hello." },
      { role: "agent", content: "SUSPEND_FIXTURE_TRANSCRIPT hello from the agent" },
    ],
  },
  submitPrompt: async () => ({ response: "Fixture submitted." }),
});
process.exit(code);
