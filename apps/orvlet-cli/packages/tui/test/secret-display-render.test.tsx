import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SECRET_DISPLAY_MASK } from "@orvlet/shared/secret-display-mask";
import type { ToolTranscriptPart } from "../src/app-model.js";
import { ToolTranscriptPartView } from "../src/app-tool-components.js";
import { resetTuiSecretDisplayForTests } from "../src/app-secret-display.js";

const secret = "sk-proj-B5mN8tQ2xVr3Jc7Wp6Ld9Hy4";

test("resumed CLI tool history masks title, result metadata, output and error before display", () => {
  resetTuiSecretDisplayForTests();
  const part: ToolTranscriptPart = {
    detailLines: [`command: echo TOKEN=${SECRET_DISPLAY_MASK}`],
    revealDetailLines: [`command: echo TOKEN=${secret}`],
    title: `Read TOKEN=${secret}`,
    resultDisplay: {
      title: `Diff API_KEY=${secret}`,
      filePath: `/tmp/credentials-${secret}.txt`,
      lines: [{ text: `+TOKEN=${secret}`, tone: "addition" }],
    },
    output: `stdout TOKEN=${secret}`,
    error: `Authorization: Bearer ${secret}`,
    status: "failed",
    toolCallId: "secret-display-test",
    toolName: "Read",
    type: "tool",
  };

  const html = renderToStaticMarkup(createElement(ToolTranscriptPartView, { part }));

  assert.ok(!html.includes(secret));
  assert.ok(html.includes("••••••••"));
  assert.equal(part.title, `Read TOKEN=${secret}`, "the stored transcript part remains unchanged");
  resetTuiSecretDisplayForTests();
});
