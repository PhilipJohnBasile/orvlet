// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/permissionActionDigest.row1967.test.tsx
// Row 1967 (specs/tool-approvals.md, "Approvals bound to the exact action"): the approval panel
// receives the broker's digest with the action, shows it, and answers with the same digest; the
// adapter that builds the v4 request content carries it too.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import type { OrvletPermissionRequest } from "@orvlet/shared";
import type { PendingInteraction } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PermissionDialog } from "../src/PermissionDialog.js";
import {
  pendingPermissionToLegacyRequest,
  permissionAnswerContent,
} from "../src/v4/pendingInteractionAdapter.js";

const DIGEST = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function request(actionDigest?: string): OrvletPermissionRequest {
  return {
    type: "permission_request",
    taskId: "task-1",
    traceId: "trace-1" as never,
    requestId: "perm_1",
    description: "Run the tests.",
    kind: "Bash",
    title: "Bash",
    options: [
      { optionId: "allowOnce", kind: "allow_once", name: "Allow once" },
      { optionId: "deny", kind: "reject_once", name: "Deny" },
    ],
    raw: { command: "pnpm test" },
    ...(actionDigest ? { actionDigest } : {}),
  };
}

function render(actionDigest?: string): Document {
  const markup = renderToStaticMarkup(
    createElement(
      OrvletIntlProvider,
      null,
      createElement(PermissionDialog, {
        request: request(actionDigest),
        workspacePath: "/tmp/project",
        onRespond: () => {
          assert.fail("Rendering cannot consent");
        },
      }),
    ),
  );
  return new JSDOM(markup).window.document;
}

test("the panel shows the action fingerprint it binds", () => {
  const document = render(DIGEST);
  const fingerprint = document.querySelector("[data-testid='permission-action-digest']");
  assert.ok(fingerprint, "the digest is rendered with the action");
  assert.match(fingerprint.textContent ?? "", /0123456789ab/u);
  assert.doesNotMatch(fingerprint.textContent ?? "", /0123456789abcdef0123/u, "only the short form is shown");
  assert.match(fingerprint.getAttribute("title") ?? "", /exact action/u);
  assert.equal(document.querySelector("[data-testid='permission-action-digest']")?.tagName, "P");
});

test("a request without a digest (legacy client) renders no fingerprint", () => {
  const document = render();
  assert.equal(document.querySelector("[data-testid='permission-action-digest']"), null);
});

test("the panel's answer content echoes the exact digest with its other content", () => {
  assert.deepEqual(permissionAnswerContent({ actionDigest: DIGEST }), { actionDigest: DIGEST });
  assert.deepEqual(permissionAnswerContent({ actionDigest: DIGEST }, { scope: "folder" }), {
    scope: "folder",
    actionDigest: DIGEST,
  });
  assert.deepEqual(permissionAnswerContent({}, { scope: "folder" }), { scope: "folder" });
  assert.equal(permissionAnswerContent({}), undefined);
});

test("the v4 payload's digest reaches the panel request unchanged", () => {
  const interaction = {
    interactionId: "perm_1",
    kind: "permission",
    anchorRowId: 1,
    createdAt: 1,
    payload: {
      kind: "permission",
      toolCallId: "call_1",
      toolName: "Bash",
      summary: "Run the tests.",
      detail: { command: "pnpm test" },
      actionDigest: DIGEST,
      options: [{ optionId: "allowOnce", label: "Allow once", kind: "allowOnce" }],
    },
  } as unknown as PendingInteraction & { payload: { kind: "permission" } };
  const adapted = pendingPermissionToLegacyRequest("session-1", interaction as never);
  assert.equal(adapted.actionDigest, DIGEST);
});
