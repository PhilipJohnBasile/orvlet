import { createExternalEditor } from "../../src/tui-external-editor.ts";
import { runTui } from "../../../tui/src/tui.tsx";

const workspaceDirectory = process.env.ORVLET_FIXTURE_WORKSPACE;
if (!workspaceDirectory) throw new Error("Disposable fixture workspace is required.");
const code = await runTui({
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  noColor: false,
  theme: "dark",
  workspaceDirectory,
  initialMode: "build",
  initialModel: "fixture/model",
  preferences: { editorLastResponse: true },
  initialResult: {
    response: "",
    restoredMessages: [
      { role: "user", content: "Say hello." },
      { role: "agent", content: "EDITOR_FIXTURE_TRANSCRIPT the agent said this" },
    ],
  },
  editDraftExternally: createExternalEditor({ env: process.env, tempRoot: workspaceDirectory }),
  submitPrompt: async () => ({ response: "Fixture submitted." }),
});
process.exit(code);
