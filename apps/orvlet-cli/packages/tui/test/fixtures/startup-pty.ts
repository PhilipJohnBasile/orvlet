// Invoked only by scripts/verify-tui-startup-pty.py with disposable paths.
// Real TUI renderer and stdin; startup and prompt submission are fixtures.
// No CLI runtime, provider, task store or clipboard callbacks are connected.
import { appendFile, writeFile } from "node:fs/promises";
import { runTui } from "../../src/tui.tsx";

const [receipt, workspaceDirectory] = process.argv.slice(2);
if (!receipt || !workspaceDirectory) throw new Error("Disposable receipt and workspace paths are required.");
await writeFile(receipt, "");
const record = async (event: unknown) => { await appendFile(receipt, `${JSON.stringify(event)}\n`); };
const code = await runTui({
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  noColor: true,
  theme: "dark",
  workspaceDirectory,
  loadStartupOptions: async () => {
    await record({ stage: "loading" });
    await new Promise((resolve) => setTimeout(resolve, 6000));
    await record({ stage: "ready" });
    return { initialMode: "build", initialModel: "fixture/model" };
  },
  submitPrompt: async (prompt) => {
    await record({ stage: "submitted", text: typeof prompt === "string" ? prompt : prompt.text });
    return { response: "PTY fixture response" };
  },
});
await record({ stage: "exit", code });
process.exit(code);
