import { runTui } from "../../../tui/src/tui.tsx";

const workspaceDirectory = process.env.ORVLET_FIXTURE_WORKSPACE;
if (!workspaceDirectory) throw new Error("Disposable fixture workspace is required.");
const fence = "`".repeat(3);
const reply = process.env.ORVLET_FIXTURE_REPLY ?? [
  "LINKS_READY",
  "Docs: [the Orvlet guide](https://example.com/guide?a=1) and bare https://example.org/bare-path here.",
  "",
  "Unsafe: [credential](https://user:secret@example.com/x) stays plain.",
  "",
  `${fence}mermaid`,
  "flowchart LR",
  "  Alpha[Start] --> Beta[Finish]",
  fence,
  "",
  "$$\\frac{a}{b} + \\sqrt{x}$$",
  "",
  "- [x] checked item",
  "- [ ] open item",
].join("\n");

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
      { role: "user", content: "Show links." },
      { role: "agent", content: reply },
    ],
  },
  submitPrompt: async () => ({ response: "Fixture submitted." }),
});
process.exit(code);
