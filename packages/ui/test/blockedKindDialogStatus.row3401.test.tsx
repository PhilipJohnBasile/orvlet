// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3401: semantic `blockedKind` dialog status badges across PermissionDialog, ElicitationDialog,
// V4UserInputDialog, Confirmation, TaskInteractionBadge, and v4 snapshot adapters.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import type { IPlatformService, OrvletElicitationRequest, OrvletPermissionRequest } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import {
  permissionRequestPayloadSchema,
  userInputRequestPayloadSchema,
  type PendingInteraction,
} from "@orvlet/shared/orvlet-protocol-v4";
import { BLOCKED_DIALOG_KINDS } from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PermissionDialog } from "../src/PermissionDialog.js";
import { ElicitationDialog } from "../src/ElicitationDialog.js";
import { V4UserInputDialog } from "../src/v4/V4UserInputDialog.js";
import { TaskInteractionBadge } from "../src/TaskInteractionBadge.js";
import {
  Confirmation,
  ConfirmationRequest,
  ConfirmationTitle,
} from "../src/components/ai-elements/confirmation.js";
import {
  inferPermissionBlockedKind,
  resolveBlockedKindStatus,
} from "../src/lib/blockedKindStatus.js";
import {
  pendingPermissionToLegacyRequest,
  pendingUserInputToElicitationRequest,
  pendingUserInputToViewModel,
} from "../src/v4/pendingInteractionAdapter.js";

function renderDoc(element: React.ReactElement): Document {
  const markup = renderToStaticMarkup(
    createElement(
      OrvletIntlProvider,
      null,
      createElement(PlatformProvider, { platform: {} as IPlatformService }, element),
    ),
  );
  return new JSDOM(markup).window.document;
}

test("row 3401: resolveBlockedKindStatus covers all canonical kinds, normalizes Pi aliases, and fails closed on unknown values", () => {
  for (const kind of BLOCKED_DIALOG_KINDS) {
    const resolved = resolveBlockedKindStatus({ blockedKind: kind, fallback: "approval" });
    assert.equal(resolved.blockedKind, kind);
    assert.ok(resolved.label.length > 0);
    assert.ok(resolved.statusText.length > 0);
  }

  assert.equal(
    resolveBlockedKindStatus({ blockedKind: "permission", fallback: "question" }).blockedKind,
    "approval",
  );
  assert.equal(
    resolveBlockedKindStatus({ blockedKind: "login", fallback: "approval" }).blockedKind,
    "credential",
  );
  // Unknown / case-mismatched values fail closed to the dialog fallback.
  assert.equal(
    resolveBlockedKindStatus({ blockedKind: "Permission", fallback: "question" }).blockedKind,
    "question",
  );
  assert.equal(
    resolveBlockedKindStatus({ blockedKind: "bogus", fallback: "sandbox" }).blockedKind,
    "sandbox",
  );

  assert.equal(inferPermissionBlockedKind({ kind: "WebFetch" }), "network");
  assert.equal(inferPermissionBlockedKind({ kind: "Bash", reason: "Reads a secret token" }), "credential");
  assert.equal(inferPermissionBlockedKind({ kind: "Bash", reason: "Outside the project sandbox" }), "sandbox");
  assert.equal(inferPermissionBlockedKind({ kind: "PluginChange", reason: "Policy check" }), "policy");
  assert.equal(inferPermissionBlockedKind({ kind: "Bash" }), "approval");
});

test("row 3401: v4 snapshot schemas normalize blockedKind aliases and adapters propagate them to dialogs", () => {
  const parsedPermission = permissionRequestPayloadSchema.parse({
    kind: "permission",
    toolCallId: "tc-1",
    toolName: "Bash",
    summary: "Run git status",
    detail: { command: "git status" },
    blockedKind: "permission",
    options: [{ optionId: "allowOnce", label: "Allow once", kind: "allowOnce" }],
  });
  assert.equal(parsedPermission.blockedKind, "approval");

  const parsedUserInput = userInputRequestPayloadSchema.parse({
    kind: "userInput",
    prompt: "Enter API key",
    freeText: true,
    sensitive: true,
    blockedKind: "login",
  });
  assert.equal(parsedUserInput.blockedKind, "credential");

  assert.throws(() =>
    permissionRequestPayloadSchema.parse({
      kind: "permission",
      toolCallId: "tc-2",
      toolName: "Bash",
      summary: "Run command",
      detail: {},
      blockedKind: "not-a-valid-kind",
      options: [],
    }),
  );

  const legacyPerm = pendingPermissionToLegacyRequest("sess-1", {
    interactionId: "perm-1",
    kind: "permission",
    anchorRowId: 1,
    createdAt: 1,
    payload: { ...parsedPermission, blockedKind: "owner_prerequisite" },
  } as unknown as PendingInteraction & { payload: typeof parsedPermission });
  assert.equal(legacyPerm.blockedKind, "owner_prerequisite");

  const viewModel = pendingUserInputToViewModel({
    interactionId: "input-1",
    kind: "userInput",
    anchorRowId: 2,
    createdAt: 2,
    payload: parsedUserInput,
  } as unknown as PendingInteraction & { payload: typeof parsedUserInput });
  assert.equal(viewModel.blockedKind, "credential");

  const elicitation = pendingUserInputToElicitationRequest("sess-1", {
    interactionId: "input-2",
    kind: "userInput",
    anchorRowId: 3,
    createdAt: 3,
    payload: {
      kind: "userInput",
      prompt: "Choose target",
      freeText: false,
      blockedKind: "question",
      questions: [{ question: "Choose target", header: "Target", options: [{ value: "a", label: "A" }] }],
    },
  } as unknown as PendingInteraction & { payload: typeof parsedUserInput });
  assert.equal(elicitation?.blockedKind, "question");
});

test("row 3401: PermissionDialog, ElicitationDialog, V4UserInputDialog, Confirmation, and TaskInteractionBadge render accessible blockedKind status", () => {
  const permRequest = (overrides: Partial<OrvletPermissionRequest> = {}): OrvletPermissionRequest => ({
    type: "permission_request",
    taskId: "task-1",
    traceId: "trace-1" as never,
    requestId: "perm-1",
    description: "Run tests",
    kind: "Bash",
    title: "Bash",
    options: [
      { optionId: "allowOnce", kind: "allow_once", name: "Allow once", response: { decision: "allow" } },
      { optionId: "deny", kind: "reject_once", name: "Deny", response: { decision: "deny" } },
    ],
    raw: { command: "pnpm test" },
    ...overrides,
  });

  // 1. PermissionDialog: default inferred `approval`, inferred `network`, explicit `owner_prerequisite`.
  const permDefaultDoc = renderDoc(
    createElement(PermissionDialog, {
      request: permRequest(),
      workspacePath: "/tmp/repo",
      onRespond: () => undefined,
    }),
  );
  const permDefaultBadge = permDefaultDoc.querySelector('[data-testid="blocked-kind-status"]');
  assert.equal(permDefaultBadge?.getAttribute("role"), "status");
  assert.equal(permDefaultBadge?.getAttribute("data-blocked-kind"), "approval");
  assert.match(permDefaultBadge?.textContent ?? "", /Approval required/);

  const permOwnerDoc = renderDoc(
    createElement(PermissionDialog, {
      request: permRequest({ blockedKind: "owner_prerequisite" }),
      workspacePath: "/tmp/repo",
      onRespond: () => undefined,
    }),
  );
  assert.equal(
    permOwnerDoc.querySelector('[data-testid="blocked-kind-status"]')?.getAttribute("data-blocked-kind"),
    "owner_prerequisite",
  );

  const permNetworkDoc = renderDoc(
    createElement(PermissionDialog, {
      request: permRequest({ kind: "WebFetch", title: "WebFetch", raw: { url: "https://example.com" } }),
      workspacePath: "/tmp/repo",
      onRespond: () => undefined,
    }),
  );
  assert.equal(
    permNetworkDoc.querySelector('[data-testid="blocked-kind-status"]')?.getAttribute("data-blocked-kind"),
    "network",
  );

  // 2. ElicitationDialog: normal question vs plan approval.
  const questionRequest: OrvletElicitationRequest = {
    type: "elicitation_request",
    taskId: "task-1",
    traceId: "trace-1" as never,
    requestId: "ask-1",
    message: "Which database should we target?",
    header: "Database",
    options: [
      { value: "sqlite", label: "SQLite" },
      { value: "postgres", label: "PostgreSQL" },
    ],
  };
  const questionDoc = renderDoc(
    createElement(ElicitationDialog, {
      request: questionRequest,
      onRespond: () => undefined,
    }),
  );
  const questionBadge = questionDoc.querySelector('[data-testid="blocked-kind-status"]');
  assert.equal(questionBadge?.getAttribute("role"), "status");
  assert.equal(questionBadge?.getAttribute("data-blocked-kind"), "question");
  assert.match(questionBadge?.textContent ?? "", /Question/);

  const planRequest: OrvletElicitationRequest = {
    type: "elicitation_request",
    taskId: "task-1",
    traceId: "trace-1" as never,
    requestId: "plan-1",
    message: "Ready to execute this plan?",
    header: "Plan",
    options: [
      { value: "approve", label: "Approve plan" },
      { value: "reject", label: "Revise" },
    ],
    schema: { interaction: "plan_approval", toolName: "ExitPlanMode" },
  };
  const planDoc = renderDoc(
    createElement(ElicitationDialog, {
      request: planRequest,
      onRespond: () => undefined,
    }),
  );
  const planBadge = planDoc.querySelector('[data-testid="blocked-kind-status"]');
  assert.equal(planBadge?.getAttribute("data-blocked-kind"), "approval");
  assert.match(planBadge?.textContent ?? "", /Plan approval/);

  // 3. V4UserInputDialog: sensitive -> credential, non-sensitive -> question.
  const sensitiveInputDoc = renderDoc(
    createElement(V4UserInputDialog, {
      model: {
        interactionId: "in-secret",
        prompt: "Enter SSH passphrase",
        freeText: true,
        sensitive: true,
        options: [],
      },
      onSubmit: () => undefined,
    }),
  );
  assert.equal(
    sensitiveInputDoc.querySelector('[data-testid="blocked-kind-status"]')?.getAttribute("data-blocked-kind"),
    "credential",
  );

  const regularInputDoc = renderDoc(
    createElement(V4UserInputDialog, {
      model: {
        interactionId: "in-question",
        prompt: "Pick an environment",
        freeText: false,
        options: [{ optionId: "staging", label: "Staging" }],
      },
      onSubmit: () => undefined,
    }),
  );
  assert.equal(
    regularInputDoc.querySelector('[data-testid="blocked-kind-status"]')?.getAttribute("data-blocked-kind"),
    "question",
  );

  // 4. AI Elements Confirmation: renders normalized blockedKind while approval-requested, hides once responded.
  const confirmReqDoc = renderDoc(
    createElement(
      Confirmation,
      {
        approval: { id: "c-1" },
        state: "approval-requested",
        blockedKind: "login",
      },
      createElement(ConfirmationRequest, null, createElement(ConfirmationTitle, null, "Sign in to continue")),
    ),
  );
  assert.equal(
    confirmReqDoc.querySelector('[data-testid="blocked-kind-status"]')?.getAttribute("data-blocked-kind"),
    "credential",
  );

  const confirmDoneDoc = renderDoc(
    createElement(Confirmation, {
      approval: { id: "c-1", approved: true },
      state: "approval-responded",
      blockedKind: "login",
    }),
  );
  assert.equal(confirmDoneDoc.querySelector('[data-testid="blocked-kind-status"]'), null);

  // 5. TaskInteractionBadge exposes data-blocked-kind on pending task pills.
  const taskBadgeDoc = renderDoc(
    createElement(TaskInteractionBadge, {
      interaction: {
        interactionId: "int-1",
        kind: "permission",
        blockedKind: "sandbox",
      },
      formatMessage: (id: string) => id,
    }),
  );
  assert.equal(
    taskBadgeDoc.querySelector("[data-task-interaction-badge]")?.getAttribute("data-blocked-kind"),
    "sandbox",
  );
});
