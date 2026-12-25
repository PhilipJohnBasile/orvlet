// specs/file-preview.md. Message link through the workspace preview boundary.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { buildMessageFileLinkTarget, MessageResponse, type MessageFileLinkTarget } from "../src/components/ai-elements/message.js";
import { mergeCodeViewerLineRanges } from "../src/components/ui/code-viewer.js";
import * as source from "../src/lib/codeViewerSource.js";
import { resolveMarkdownFileLink } from "../src/lib/markdownFileLink.js";

const scope = { workspacePath: "/work", workspaceIdentity: "ssh:alpha", workspaceRemoteSessionId: "remote-A" };
function target(href: string) {
  const file = resolveMarkdownFileLink(scope.workspacePath, href)!;
  return buildMessageFileLinkTarget({
    ...scope, href, label: "go", path: file.path, line: file.lineNumber, column: file.columnNumber, lineRanges: file.lineRanges,
  });
}

test("opening and reopening one file preserves all merged ranges and the remote session", () => {
  const file = target("./foo.ts:40-45,10-12,10-11");
  const expected = [{ startLine: 10, endLine: 12 }, { startLine: 40, endLine: 45 }];
  assert.deepEqual(file.lineRanges, expected);
  const first = source.fileLinkPreviewSource(file);
  assert.ok(first.lineRequestId);
  assert.deepEqual(first, {
    type: "file", path: "/work/foo.ts", title: "foo.ts", ...scope, line: 10, lineRanges: expected, lineRequestId: first.lineRequestId,
  });
  const repeat = source.fileLinkPreviewSource(file);
  assert.notEqual(repeat.lineRequestId, first.lineRequestId);
  const other = source.fileLinkPreviewSource(target("./foo.ts#L30C7-L35C8"));
  assert.equal(other.line, 30);
  assert.equal(other.column, 7);
  assert.deepEqual(other.lineRanges, [{ startLine: 30, endLine: 35 }]);
  const plain = source.fileLinkPreviewSource(target("./foo.ts"));
  assert.equal(plain.lineRequestId, undefined);
  assert.equal(plain.lineRanges, undefined);
  assert.equal(plain.line, undefined);
});

test("unsafe line integers cannot enter the selector loop or the citation request", () => {
  const bad = Number.MAX_SAFE_INTEGER + 1;
  assert.deepEqual(mergeCodeViewerLineRanges([{ startLine: bad, endLine: bad }]), []);
  const file = target("./foo.ts:10,9007199254740992-9007199254740994");
  assert.deepEqual(file.lineRanges, [{ startLine: 10, endLine: 10 }]);
});

test("real message link rewriting retains both spans and the column through button activation", async () => {
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const opened: MessageFileLinkTarget[] = [];
  const platform = {} as React.ComponentProps<typeof PlatformProvider>["platform"];
  try {
    await act(async () => root.render(
      <OrvletIntlProvider><PlatformProvider platform={platform}><TooltipProvider>
        <MessageResponse {...scope} streaming={false} onOpenFileLink={(file) => opened.push(file)}>
          {"[two](./foo.ts:10-12,40-45) [column](./foo.ts#L30C7-L35C8)"}
        </MessageResponse>
      </TooltipProvider></PlatformProvider></OrvletIntlProvider>,
    ));
    const buttons = node.querySelectorAll<HTMLButtonElement>('button[title="/work/foo.ts"]');
    assert.equal(buttons.length, 2, node.textContent ?? "missing citation buttons");
    for (const button of buttons) await act(async () => button.click());
    assert.deepEqual(opened.map(source.fileLinkPreviewSource).map((file) => file.lineRanges), [
      [{ startLine: 10, endLine: 12 }, { startLine: 40, endLine: 45 }],
      [{ startLine: 30, endLine: 35 }],
    ]);
    assert.equal(opened[1]?.column, 7);
    assert.equal(opened[0]?.workspaceRemoteSessionId, scope.workspaceRemoteSessionId);
  } finally {
    await act(async () => root.unmount());
    node.remove();
  }
});
