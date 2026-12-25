// Pending production approval shapes contain input, not post-execution file-change metadata.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import type { IServiceAccessor } from "@orvlet/services";
import type { OrvletPermissionRequest } from "@orvlet/shared";
import { PERMISSION_FULL_ACCESS_OPTION_ID } from "@orvlet/shared/orvlet-protocol-v4";
import { EditToolCallBlock } from "../src/ToolCallBlocks/renderers/edit.js";
import type { ToolCallBlockRenderContext } from "../src/ToolCallBlocks/shared.js";
import { PermissionDialog } from "../src/PermissionDialog.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { useRemoteWorkspaceSessionStore } from "../src/store/remoteWorkspaceSessionStore.js";
import { testDom } from "./domGlobals.js";

const oldToken = "sk-proj-ROW1396SYNTHETICOLD1234567890";
const newToken = "sk-proj-ROW1396SYNTHETICNEW1234567890";
const actualAdd = "*** Begin Patch\n*** Add File: row1396-sk-proj-ROW1396SYNTHETICPATH1234567890.txt\n+TOKEN=sk-proj-ROW1396SYNTHETICOLD1234567890\n*** End Patch";
const cases = [
  ["actual SECRET09 create", actualAdd],
  ["update", `*** Begin Patch\n*** Update File: owned.txt\n@@\n-TOKEN=${oldToken}\n+TOKEN=${newToken}\n*** End Patch`],
  ["delete", "*** Begin Patch\n*** Delete File: owned.txt\n*** End Patch"],
  ["multi-file including move and inert markup", `*** Begin Patch\n*** Add File: a.txt\n+TOKEN=${newToken}\n+<script>synthetic()</script>\n*** Update File: b.txt\n*** Move to: moved.txt\n@@\n-TOKEN=${oldToken}\n+TOKEN=${newToken}\n*** Delete File: c.txt\n*** Add File: d.txt\n+fourth file\n*** End Patch\n`],
] as const;

function requestFor(toolName: string, input: unknown, inputKey: "input" | "rawInput" = "input"): OrvletPermissionRequest {
  const options: OrvletPermissionRequest["options"] = [
    { optionId: "once", kind: "allow_once", name: "Allow" },
    { optionId: "always", kind: "allow_always", name: "Always allow in this project" },
    { optionId: "deny", kind: "reject_once", name: "Deny" },
    { optionId: PERMISSION_FULL_ACCESS_OPTION_ID, kind: "custom", name: "Full access" },
  ];
  return {
    type: "permission_request", taskId: "owned-task",
    traceId: "owned-trace" as OrvletPermissionRequest["traceId"],
    requestId: "owned-request", kind: toolName, title: toolName, options,
    raw: {
      requestId: "owned-request", sessionId: "owned-task", toolCallId: "row1396-add",
      toolName, [inputKey]: input, options,
      reason: "Tool has side effects and requires approval",
    },
  };
}

for (const [name, patch] of cases) test(`ApplyPatch ${name} displays exact raw pending patch without consent or fabricated metadata`, () => {
  const request = requestFor("ApplyPatch", { patch_text: patch });
  const before = JSON.stringify(request);
  let responses = 0;
  const html = renderToStaticMarkup(<OrvletIntlProvider>
    <PermissionDialog request={request} workspacePath="/owned/project" onRespond={() => { responses += 1; }} />
  </OrvletIntlProvider>);
  const dom = new JSDOM(html);
  try {
    const panel = dom.window.document.querySelector('[data-testid="permission-panel"]');
    assert.ok(panel);
    const preview = panel.querySelector('[data-testid="permission-patch-preview"]');
    assert.ok(preview);
    assert.equal(preview.querySelector("pre")?.textContent, patch);
    assert.equal(preview.querySelector("details"), null);
    assert.equal(preview.querySelector("script"), null);
    assert.equal(panel.querySelector('[data-testid="secret-mask-notice"]'), null);
    assert.equal(panel.querySelector('[data-testid="secret-reveal"]'), null);
    assert.deepEqual([...panel.querySelectorAll("[data-permission-option-kind]")].map(node => node.getAttribute("data-permission-option-kind")), ["allowOnce", "allowAlways", "rejectOnce"]);
    assert.equal(responses, 0);
    assert.equal(JSON.stringify(request), before);
  } finally { dom.window.close(); }
});

test("legacy rawInput keeps patch bytes, while another tool or non-string field does not fabricate a patch preview", () => {
  for (const [toolName, input, key, expected] of [
    ["ApplyPatch", { patch_text: actualAdd }, "rawInput", actualAdd],
    ["Read", { file_path: "owned.txt", patch_text: actualAdd }, "input", null],
    ["ApplyPatch", { patch_text: { content: actualAdd } }, "input", null],
  ] as const) {
    const request = requestFor(toolName, input, key);
    const html = renderToStaticMarkup(<OrvletIntlProvider>
      <PermissionDialog request={request} workspacePath="/owned/project" onRespond={() => assert.fail("Rendering cannot consent")} />
    </OrvletIntlProvider>);
    const dom = new JSDOM(html);
    try {
      const preview = dom.window.document.querySelector('[data-testid="permission-patch-preview"]');
      if (expected === null) assert.equal(preview, null);
      else assert.equal(preview?.querySelector("pre")?.textContent, expected);
    } finally { dom.window.close(); }
  }
});

async function mount(request: OrvletPermissionRequest, services: IServiceAccessor) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const responses: unknown[][] = [];
  await act(async () => root.render(
    <ServiceProvider services={services}><TabStoreProvider><OrvletIntlProvider>
      <PermissionDialog request={request} workspacePath="/owned/project" onRespond={(...args) => { responses.push(args); }} />
    </OrvletIntlProvider></TabStoreProvider></ServiceProvider>,
  ));
  return { container, responses, async close() { await act(async () => root.unmount()); container.replaceChildren(); } };
}

test("actual pending ApplyPatch panel keeps normal explicit once/deny confirmation and raw request unchanged", async () => {
  for (const choice of ["allowOnce", "rejectOnce"] as const) {
    const request = requestFor("ApplyPatch", { patch_text: actualAdd });
    const before = JSON.stringify(request);
    const h = await mount(request, {} as IServiceAccessor);
    try {
      assert.equal(h.container.querySelector('[data-testid="permission-patch-preview"] pre')?.textContent, actualAdd);
      assert.equal(h.responses.length, 0);
      const option = h.container.querySelector<HTMLButtonElement>(`[data-permission-option-kind="${choice}"]`);
      assert.ok(option);
      if (choice === "rejectOnce") await act(async () => option.click());
      assert.equal(h.responses.length, 0);
      const confirm = h.container.querySelector<HTMLButtonElement>('button[aria-label="Confirm"]');
      assert.ok(confirm);
      await act(async () => confirm.click());
      assert.equal(h.responses.length, 1);
      assert.equal(h.responses[0]?.[0], request.requestId);
      assert.equal(h.responses[0]?.[1], request.options[choice === "allowOnce" ? 0 : 2]);
      assert.equal(JSON.stringify(request), before);
    } finally { await h.close(); }
  }
});

test("Edit raw old/new fragment remains unmasked and expanded when the owned file cannot supply a whole-file diff", async () => {
  const previous = useRemoteWorkspaceSessionStore.getState();
  useRemoteWorkspaceSessionStore.setState({ baseServices: null, sessionsById: {}, sessionIdByWorkspacePath: {}, sessionIdByWorkspaceIdentity: {} });
  const reads: string[] = [];
  let writes = 0;
  const request = requestFor("Edit", { file_path: "owned.txt", old_string: `TOKEN=${oldToken}`, new_string: `TOKEN=${newToken}` });
  const before = JSON.stringify(request);
  const services = {
    fileService: {
      async readTextFile(params: { path: string }) {
        reads.push(params.path);
        return { content: "", isBinary: true, truncated: false };
      },
      async writeWorkspaceTextFile() { writes += 1; },
    },
  } as unknown as IServiceAccessor;
  const h = await mount(request, services);
  try {
    assert.deepEqual(reads, ["/owned/project/owned.txt"]);
    const preview = h.container.querySelector("[data-inline-diff-preview]");
    assert.ok(preview);
    assert.ok(preview.textContent?.includes(oldToken));
    assert.ok(preview.textContent?.includes(newToken));
    assert.equal(h.responses.length, 0);
    assert.equal(writes, 0);
    assert.equal(JSON.stringify(request), before);
  } finally {
    await h.close();
    useRemoteWorkspaceSessionStore.setState(previous);
  }
});


test("multi-file admission overrides expand every child; ordinary history retains collapsed defaults", () => {
  const toolCall = { toolId: "layout-regression-unique", kind: "edit", title: "MultiEdit", input: {}, status: "completed" as const };
  const context: ToolCallBlockRenderContext = {
    toolCallNode: { toolCall, childToolCalls: [] }, workspacePath: "/owned/project",
    displayModel: { inlinePreview: { type: "none" }, planResult: null, viewerSource: null, viewerLabelId: "codeViewer.viewCode", showSummaryFileLink: false, showInput: false, showOutput: false, showKind: false },
    viewerSource: null, isRunning: false, statusLabel: "", childToolList: null,
    rawFileSummaries: ["a.txt", "b.txt"].map(name => ({
      path: `/owned/project/${name}`, fileName: name, filePath: name, actionLabel: "Edited" as const, operationKind: "edit" as const, fileIconSrc: "",
      patch: `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-TOKEN=${oldToken}\n+TOKEN=${newToken}`,
    })),
  };
  for (const approval of [false, true]) {
    const html = renderToStaticMarkup(<OrvletIntlProvider><EditToolCallBlock {...context}
      toolCallNode={{...context.toolCallNode, toolCall: {...toolCall, toolId: `layout-${approval}`}}}
      {...(approval ? {isApprovalPreview: true, canToggle: false, forceOpen: true} : {})}
    /></OrvletIntlProvider>);
    const dom = new JSDOM(html);
    try {
      const diffs = dom.window.document.querySelectorAll("[data-inline-diff-preview]");
      assert.equal(diffs.length, approval ? 2 : 0, "Both child payloads must follow the admission override");
      if (approval) for (const diff of diffs) {
        assert.ok(diff.textContent?.includes(oldToken));
        assert.ok(diff.textContent?.includes(newToken));
      }
    } finally { dom.window.close(); }
  }
});
