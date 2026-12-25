import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionReplayStep } from "@orvlet/shared/session-replay";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { SessionReplayView } from "../src/replay/SessionReplayView.js";

const secret = "sk-proj-Z8uR3nK5pLt6Jc9Wx2Vm7Yd4";

const steps: SessionReplayStep[] = [
  {
    index: 0,
    timestamp: 0,
    depth: 0,
    kind: "user",
    text: `Please use TOKEN=${secret}`,
    attachments: [`credential-${secret}.txt`],
  },
  {
    index: 1,
    timestamp: 1,
    depth: 0,
    kind: "assistant",
    text: `I found API_KEY=${secret} in the task output.`,
  },
  {
    index: 2,
    timestamp: 2,
    depth: 0,
    kind: "tool",
    toolName: "Bash",
    subject: `TOKEN=${secret}`,
    status: "completed",
    input: JSON.stringify({ command: `echo TOKEN=${secret}` }),
    output: `API_KEY=${secret}`,
  },
  {
    index: 3,
    timestamp: 3,
    depth: 0,
    kind: "diff",
    toolName: "Edit",
    files: [
      {
        path: `change-${secret}.txt`,
        additions: 1,
        deletions: 0,
        lines: [`+TOKEN=${secret}`],
      },
    ],
  },
  {
    index: 4,
    timestamp: 4,
    depth: 1,
    kind: "subagent-end",
    subagentId: "subagent-1",
    agentType: "worker",
    title: `Review TOKEN=${secret}`,
    status: "success",
    summary: `Saved API_KEY=${secret} to the file.`,
  },
];

test("all replayed history text is masked before display", () => {
  const html = renderToStaticMarkup(
    createElement(
      OrvletIntlProvider,
      null,
      createElement(SessionReplayView, { steps, position: steps.length - 1 }),
    ),
  );

  assert.ok(!html.includes(secret));
  assert.ok(html.includes("••••••••"));
  assert.match(html, /data-testid="secret-reveal"/u);
});
