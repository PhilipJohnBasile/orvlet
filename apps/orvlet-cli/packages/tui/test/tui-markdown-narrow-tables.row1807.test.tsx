// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-markdown-narrow-tables.row1807.test.tsx
// Row 1807 (specs/tui-v537-cli-refresh.md): a Markdown table wider than the terminal is rendered as
// key/value records instead of wrapped columns, keeping link targets.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import { TuiApp } from "../src/app.tsx";
import { prepareTerminalMarkdown } from "../src/app-markdown-extensions.ts";
import { splitTableRow, tableGridWidth } from "../src/app-markdown-tables.ts";
import type { TuiOptions } from "../src/types.ts";
import { waitForFrameWhere } from "./support/frame-wait.ts";

const TABLE = [
  "| Package | Description | Docs |",
  "| --- | --- | :-: |",
  "| alpha | The first package in the long list of packages | [guide](https://example.com/alpha/guide) |",
  "| beta | The second package with a rather long description too | https://example.com/beta |",
].join("\n");

test("a table that fits is left to the renderer and a wider one becomes records", () => {
  const unchanged = prepareTerminalMarkdown(TABLE);
  assert.match(unchanged, /^\| Package \| Description \| Docs \|\n\| --- \|/u, "no width: the grid stays");
  assert.equal(prepareTerminalMarkdown(TABLE, { width: 200 }), unchanged, "a table that fits is unchanged");
  const narrow = prepareTerminalMarkdown(TABLE, { width: 60 });
  assert.equal(
    narrow,
    [
      "**Row 1**",
      "- Package: alpha",
      "- Description: The first package in the long list of packages",
      "- Docs: guide <https://example.com/alpha/guide>",
      "",
      "**Row 2**",
      "- Package: beta",
      "- Description: The second package with a rather long description too",
      "- Docs: <https://example.com/beta>",
    ].join("\n"),
  );
});

test("link targets survive, escaped pipes stay in the cell, and code fences are not touched", () => {
  assert.deepEqual(splitTableRow("| a \\| b | c |"), ["a \\| b", "c"]);
  assert.ok(tableGridWidth(["a", "b"], [["x", "y"]]) < 20);
  const piped = prepareTerminalMarkdown("| key | value |\n|---|---|\n| a \\| b | [site](https://example.org/x) |", { width: 12 });
  assert.match(piped, /- key: a \| b/u);
  assert.match(piped, /- value: site <https:\/\/example\.org\/x>/u);
  const fenced = "```\n" + TABLE + "\n```";
  assert.equal(prepareTerminalMarkdown(fenced, { width: 20 }), fenced);
  const partial = "| a | b |\n";
  assert.equal(prepareTerminalMarkdown(partial, { width: 4 }), partial, "a table without its delimiter row is left alone");
});

test("the rendered transcript shows records in a narrow terminal and the grid in a wide one", async () => {
  async function render(columns: number) {
    const stream = new PassThrough() as unknown as NodeJS.WriteStream;
    const options: TuiOptions = {
      noColor: true,
      stderr: stream,
      stdout: stream,
      stdin: new PassThrough() as unknown as NodeJS.ReadStream,
      initialMode: "build",
      initialModel: "fixture/model-a",
      submitPrompt: async () => ({ response: `Packages:\n\n${TABLE}\n\nDone.` }),
    };
    const setup = await testRender(
      React.createElement(TuiApp, {
        options,
        onExit: () => undefined,
        copySelection: async () => ({ kind: "empty" as const }) as never,
        hasCopyableSelection: () => false,
      }),
      { width: columns, height: 50 },
    );
    try {
      await act(async () => {
        await setup.mockInput.typeText("list");
      });
      await act(async () => {
        setup.mockInput.pressEnter();
      });
      return await waitForFrameWhere({
        step: async () => {
          await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
          await setup.renderOnce();
        },
        capture: () => setup.captureCharFrame(),
        predicate: (frame) => frame.includes("Done."),
      });
    } finally {
      await act(async () => {
        setup.renderer.destroy();
      });
    }
  }
  const narrow = await render(70);
  assert.match(narrow, /Row 1/u);
  assert.match(narrow, /Package: alpha/u);
  assert.match(narrow, /https:\/\/example\.com\/alpha\/guide/u, "the link target stays visible");
  const wide = await render(200);
  assert.doesNotMatch(wide, /Row 1/u);
  assert.match(wide, /Package/u);
});
