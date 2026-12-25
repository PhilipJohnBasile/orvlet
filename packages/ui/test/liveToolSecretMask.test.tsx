import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskChatToolCallTreeNode } from "../src/lib/toolCallTree.js";
import { ToolCallBlock } from "../src/ToolCallBlocks.js";
import { projectToolCallNodeForDisplay } from "../src/ToolCallBlocks/secretMasking.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

const secret = "sk-proj-Q7rT2mX9vLp4Kd8Wz3Hn6Yb1";

function genericToolCall(): TaskChatToolCallTreeNode {
  return {
    toolCall: {
      toolId: "generic-secret-mask-test",
      toolName: "UnknownTool",
      kind: "unknown",
      title: `Result for TOKEN=${secret}`,
      input: {
        command: `print TOKEN=${secret}`,
        credentials: { api_key: "opaque-key-123456" },
      },
      output: { text: `API_KEY=${secret}` },
      status: "completed",
      raw: { rawOutput: `raw password=${secret}` },
    },
    childToolCalls: [],
  } as unknown as TaskChatToolCallTreeNode;
}

test("generic live tool cards mask visible fields without modifying the source row", () => {
  const source = genericToolCall();
  const projection = projectToolCallNodeForDisplay(source);

  assert.notEqual(projection.node, source);
  assert.ok(projection.maskedCount > 0);
  assert.ok(JSON.stringify(projection.node).includes("••••••••"));
  assert.ok(JSON.stringify(projection.node).includes(secret) === false);
  assert.ok(!JSON.stringify(projection.node).includes("opaque-key-123456"));
  assert.ok(JSON.stringify(source).includes(secret), "the stored/source row remains unchanged");

  const html = renderToStaticMarkup(
    createElement(
      OrvletIntlProvider,
      null,
      createElement(ToolCallBlock, { toolCallNode: source, workspacePath: "/tmp" }),
    ),
  );

  assert.ok(!html.includes(secret), "title, parameters and result are masked in the rendered card");
  assert.ok(html.includes("••••••••"));
  assert.match(html, /data-testid="secret-reveal"/u);
});

test("generic live tool card errors are part of the display projection", () => {
  const source = genericToolCall();
  source.toolCall.error = `Authorization: Bearer ${secret}`;
  const { node, maskedCount } = projectToolCallNodeForDisplay(source);

  assert.ok(maskedCount > 0);
  assert.ok(!JSON.stringify(node).includes(secret));
  assert.equal(source.toolCall.error, `Authorization: Bearer ${secret}`);
});

function numericToolCall(): TaskChatToolCallTreeNode {
  return {
    toolCall: {
      toolId: "numeric-secret-mask-test",
      toolName: "UnknownTool",
      kind: "unknown",
      title: "123456789",
      input: { credentials: { password: 123456789 } },
      status: "completed",
    },
    childToolCalls: [],
  } as unknown as TaskChatToolCallTreeNode;
}

test("numeric sensitive fields mask once without changing the source numeric type", () => {
  const source = numericToolCall();
  const before = JSON.stringify(source);
  const { node, maskedCount } = projectToolCallNodeForDisplay(source);

  assert.equal(maskedCount, 1);
  assert.ok(!JSON.stringify(node).includes("123456789"));
  assert.equal(JSON.stringify(source), before);
  assert.deepEqual(source.toolCall.input, { credentials: { password: 123456789 } });
  assert.equal(node.toolCall.toolId, source.toolCall.toolId);
});

test("numeric sensitive fields hide matching tool-card title text and offer confirmed reveal", () => {
  const source = numericToolCall();
  const html = renderToStaticMarkup(
    createElement(
      OrvletIntlProvider,
      null,
      createElement(ToolCallBlock, { toolCallNode: source, workspacePath: "/tmp" }),
    ),
  );

  assert.ok(!html.includes("123456789"));
  assert.ok(html.includes("••••••••"));
  assert.match(html, /data-testid="secret-reveal"/u);
});

test("ordinary numbers retain their type even when equal to a sensitive numeric field", () => {
  const source = numericToolCall();
  source.toolCall.input = {
    credentials: { password: 123456789 },
    count: 123456789,
    enabled: true,
    passwordOptional: null,
  };
  const { node, maskedCount } = projectToolCallNodeForDisplay(source);

  assert.equal(maskedCount, 1);
  assert.deepEqual(node.toolCall.input, {
    credentials: { password: "••••••••" },
    count: 123456789,
    enabled: true,
    passwordOptional: null,
  });
  assert.equal(node.toolCall.title, "••••••••");
  assert.deepEqual(source.toolCall.input, {
    credentials: { password: 123456789 },
    count: 123456789,
    enabled: true,
    passwordOptional: null,
  });
});

test("numeric masking keeps detector thresholds, primitive controls and repeated-value counts", () => {
  const source = numericToolCall();
  source.toolCall.title = "Primitive controls";
  source.toolCall.input = {
    password: [123456789, 123456789],
    api_key: "123456789",
    token: false,
    optional_secret: null,
    short_password: 12345,
    count: 7,
    invalid_password: Number.POSITIVE_INFINITY,
  };
  const { node, maskedCount } = projectToolCallNodeForDisplay(source);

  assert.equal(maskedCount, 1, "identical numeric and string values contribute once");
  assert.deepEqual(node.toolCall.input, {
    password: ["••••••••", "••••••••"],
    api_key: "••••••••",
    token: false,
    optional_secret: null,
    short_password: 12345,
    count: 7,
    invalid_password: Number.POSITIVE_INFINITY,
  });
});
