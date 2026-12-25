import { createNodeClipboardTextReader } from "../../src/clipboard-text-reader.js";
import { createNodeClipboardTextWriter } from "../../src/clipboard-text.js";
import { runTui } from "../../../tui/src/tui.tsx";

const workspaceDirectory = process.env.ORVLET_FIXTURE_WORKSPACE;
if (!workspaceDirectory) throw new Error("Disposable fixture workspace is required.");

const code = await runTui({
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  noColor: true,
  theme: "dark",
  workspaceDirectory,
  initialMode: "build",
  initialModel: "fixture/model",
  initialResult: {
    response: "",
    restoredMessages: [
      { role: "user", content: "Fixture question before selected text." },
      { role: "agent", content: "TARGET_UNIQUE_SELECTION fixture clipboard payload." },
    ],
  },
  submitPrompt: async () => ({ response: "Fixture submitted." }),
  writeClipboardText: createNodeClipboardTextWriter({ platform: "darwin", stdout: process.stdout }),
  readClipboardText: createNodeClipboardTextReader({ platform: "darwin" }),
});
process.exit(code);
