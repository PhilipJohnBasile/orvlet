// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Focused unit tests for SessionPane concern-split modules (row 3494):
// - buildAppSlashCommands
// - dispatchLocalSendSlashCommand
// - dispatchMultiAgentSendCommand
// - dispatchDraftSessionSend

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { DesignImplementationScopeError } from "@orvlet/shared/design-canvas";
import type { CommandAck, CommandType } from "@orvlet/shared/orvlet-protocol-v4";
import {
  clearTurnToolWithholding,
  takeTurnToolWithholding,
} from "@/v4/composer/turnToolWithholdingStore.js";
import type {
  SessionPaneDispatchCommand,
  SessionPaneDraftConfig,
  SessionPaneSendSubmission,
} from "@/v4/session-pane/types.js";

const toastCalls: string[] = [];
mock.module("@/components/ui/toast.js", {
  namedExports: {
    toast: (message: string) => {
      toastCalls.push(message);
      return toastCalls.length;
    },
    dismissToast: () => {},
    updateToast: () => {},
  },
});

const { buildAppSlashCommands } = await import("@/v4/session-pane/buildAppSlashCommands.js");
const { dispatchDraftSessionSend } = await import("@/v4/session-pane/dispatchDraftSessionSend.js");
const { dispatchLocalSendSlashCommand } = await import(
  "@/v4/session-pane/dispatchLocalSendSlashCommand.js"
);
const { dispatchMultiAgentSendCommand } = await import(
  "@/v4/session-pane/dispatchMultiAgentSendCommand.js"
);

const mockIntl = {
  formatMessage: ({ id }: { id: string }) => id,
} as never;

const noopHandler = { handleCommandText: () => null };

function makeBaseLocalInput(
  overrides: Partial<Parameters<typeof dispatchLocalSendSlashCommand>[0]> = {},
): Parameters<typeof dispatchLocalSendSlashCommand>[0] {
  return {
    text: "hello world",
    options: undefined,
    sessionId: "sess-1",
    workspacePath: "/work/repo",
    workspaceIdentity: undefined,
    remoteSessionId: null,
    workspaceKey: "/work/repo",
    intl: mockIntl,
    cliSlashCommandNames: new Set<string>(),
    costSlashCommandAvailable: true,
    resumeSlashCommandAvailable: true,
    sessionInfoSlashCommandAvailable: true,
    modelSelectionView: null,
    sharedSettings: undefined,
    gitService: {} as never,
    artifactService: undefined as never,
    designOpener: null as never,
    voiceToggleRef: { current: () => {} },
    coreSlashCommands: { handleCommandText: () => null },
    continuationCommands: noopHandler,
    taskLoopCommands: noopHandler,
    learnCommand: noopHandler,
    phoneControlCommand: noopHandler,
    reviewSlashCommands: noopHandler,
    agentSwitchCommands: noopHandler,
    pluginPanelCommands: noopHandler,
    collabCommands: [],
    setContextDialogOpen: () => {},
    setDoctorDialogOpen: () => {},
    setCostDialogOpen: () => {},
    setResumeDialogOpen: () => {},
    setSessionInfoDialogOpen: () => {},
    openLastModelRequest: () => {},
    openProviderRateLimits: () => {},
    handleDraftSwitchMode: () => {},
    dispatchCommand: async () => ({ status: "accepted", commandId: "cmd-1" }) as CommandAck,
    ...overrides,
  };
}

test("buildAppSlashCommands gates session-scoped commands, respects CLI overrides, and delegates callbacks", () => {
  const calls: string[] = [];
  const voiceToggleRef = { current: () => calls.push("voice") };
  const sendCompressionCommandRef = {
    current: (cmd: "/compact" | "/clear") => calls.push(`compress:${cmd}`),
  };

  const draftCommands = buildAppSlashCommands({
    sessionId: null,
    intl: mockIntl,
    cliSlashCommandNames: new Set(["boost"]),
    manageSlashCommands: [],
    sideAppSlashCommands: undefined,
    continuationAppCommands: [],
    taskLoopAppCommands: [],
    learnAppCommands: [],
    phoneControlAppCommands: [],
    collabCommands: [],
    reviewSlashAppCommands: [],
    agentSwitchAppCommands: [],
    pluginPanelAppCommands: [],
    coreSlashAppCommands: [],
    presetAppCommands: [],
    promptTemplateAppCommands: [],
    sessionRecapAppCommands: [],
    taskColorAppCommands: [],
    taskNameAppCommands: [],
    councilSlashCommandAvailable: true,
    voiceSlashCommandAvailable: false,
    costSlashCommandAvailable: false,
    sessionInfoSlashCommandAvailable: false,
    resumeSlashCommandAvailable: true,
    voiceToggleRef,
    sendCompressionCommandRef,
    requestOnboardingDialog: () => calls.push("welcome"),
    setContextDialogOpen: () => calls.push("context"),
    setDoctorDialogOpen: () => calls.push("doctor"),
    setCostDialogOpen: () => calls.push("cost"),
    setSessionInfoDialogOpen: () => calls.push("session"),
    setResumeDialogOpen: () => calls.push("resume"),
    openLastModelRequest: () => calls.push("request"),
    openProviderRateLimits: () => calls.push("limits"),
  });

  assert.ok(draftCommands);
  const draftNames = new Set(draftCommands.map((c) => c.value));
  assert.ok(draftNames.has("council"));
  assert.ok(draftNames.has("resume"));
  assert.ok(draftNames.has("review"));
  assert.ok(!draftNames.has("boost"), "CLI /boost suppresses app /boost");
  assert.ok(!draftNames.has("clear"), "draft hides session-only /clear");
  assert.ok(!draftNames.has("request"), "draft hides session-only /request");
  assert.ok(!draftNames.has("limits"), "draft hides session-only /limits");

  const sessionCommands = buildAppSlashCommands({
    sessionId: "sess-42",
    intl: mockIntl,
    cliSlashCommandNames: new Set(),
    manageSlashCommands: [],
    sideAppSlashCommands: undefined,
    continuationAppCommands: [],
    taskLoopAppCommands: [],
    learnAppCommands: [],
    phoneControlAppCommands: [],
    collabCommands: [],
    reviewSlashAppCommands: [],
    agentSwitchAppCommands: [],
    pluginPanelAppCommands: [],
    coreSlashAppCommands: [],
    presetAppCommands: [],
    promptTemplateAppCommands: [],
    sessionRecapAppCommands: [],
    taskColorAppCommands: [],
    taskNameAppCommands: [],
    councilSlashCommandAvailable: false,
    voiceSlashCommandAvailable: true,
    costSlashCommandAvailable: true,
    sessionInfoSlashCommandAvailable: true,
    resumeSlashCommandAvailable: false,
    voiceToggleRef,
    sendCompressionCommandRef,
    requestOnboardingDialog: () => calls.push("welcome"),
    setContextDialogOpen: () => calls.push("context"),
    setDoctorDialogOpen: () => calls.push("doctor"),
    setCostDialogOpen: () => calls.push("cost"),
    setSessionInfoDialogOpen: () => calls.push("session"),
    setResumeDialogOpen: () => calls.push("resume"),
    openLastModelRequest: () => calls.push("request"),
    openProviderRateLimits: () => calls.push("limits"),
  });

  assert.ok(sessionCommands);
  const byName = new Map(sessionCommands.map((c) => [c.value, c]));
  byName.get("voice")?.run();
  byName.get("clear")?.run();
  byName.get("context")?.run();
  byName.get("doctor")?.run();
  byName.get("cost")?.run();
  byName.get("session")?.run();
  byName.get("request")?.run();
  byName.get("limits")?.run();
  assert.deepEqual(calls, [
    "voice",
    "compress:/clear",
    "context",
    "doctor",
    "cost",
    "session",
    "request",
    "limits",
  ]);
});

test("dispatchLocalSendSlashCommand isolates /withhold by remote workspaceKey and handles /plan + local dialogs", async () => {
  const remoteKeyA = "remote:host-a:/shared/path";
  const remoteKeyB = "remote:host-b:/shared/path";
  clearTurnToolWithholding(remoteKeyA);
  clearTurnToolWithholding(remoteKeyB);

  const withholdOutcome = await dispatchLocalSendSlashCommand(
    makeBaseLocalInput({
      text: "/withhold Read, Grep",
      workspacePath: "/shared/path",
      workspaceIdentity: remoteKeyA,
      workspaceKey: remoteKeyA,
    }),
  );
  assert.deepEqual(withholdOutcome, { handled: true, result: "sent" });
  assert.deepEqual(takeTurnToolWithholding(remoteKeyB), []);
  assert.deepEqual(takeTurnToolWithholding(remoteKeyA), ["Read", "Grep"]);

  let switchedMode: string | null = null;
  const emptyPlan = await dispatchLocalSendSlashCommand(
    makeBaseLocalInput({
      text: "/plan",
      handleDraftSwitchMode: (mode) => {
        switchedMode = mode;
      },
    }),
  );
  assert.deepEqual(emptyPlan, { handled: true, result: "sent" });
  assert.equal(switchedMode, "plan");

  const planWithTask = await dispatchLocalSendSlashCommand(
    makeBaseLocalInput({
      text: "/plan refactor session pane",
      options: {
        submission: {
          mode: "build",
          planEnabled: false,
          modelSelection: { providerId: "local", modelId: "m1" },
        } as SessionPaneSendSubmission,
      },
    }),
  );
  assert.equal(planWithTask.handled, false);
  if (!planWithTask.handled) {
    assert.equal(planWithTask.submission?.planEnabled, true);
    assert.equal(planWithTask.slashCommand?.kind, "planShortcut");
  }

  let openedContext = false;
  const ctxRes = await dispatchLocalSendSlashCommand(
    makeBaseLocalInput({
      text: "/context",
      setContextDialogOpen: () => {
        openedContext = true;
      },
    }),
  );
  assert.deepEqual(ctxRes, { handled: true, result: "sent" });
  assert.equal(openedContext, true);
});

test("dispatchLocalSendSlashCommand refuses mismatched design-implementation workspace identity", async () => {
  await assert.rejects(
    () =>
      dispatchLocalSendSlashCommand(
        makeBaseLocalInput({
          sessionId: "sess-1",
          workspacePath: "/shared/repo",
          workspaceIdentity: "remote:host-a:/shared/repo",
          workspaceKey: "remote:host-a:/shared/repo",
          options: {
            selectedDesign: {
              taskId: "sess-1",
              workspacePath: "/shared/repo",
              workspaceIdentity: "remote:host-b:/shared/repo",
              documentPath: "/shared/repo/design.html",
              selection: { frameId: "f1" },
            } as never,
          },
        }),
      ),
    DesignImplementationScopeError,
  );
});

test("dispatchMultiAgentSendCommand rejects attachments and refuses /boost on remote workspaces", async () => {
  toastCalls.length = 0;

  const withAttachments = await dispatchMultiAgentSendCommand({
    text: "/moa compare designs",
    hasAttachments: true,
    sessionId: "sess-1",
    workspacePath: "/work/repo",
    workspaceIdentity: undefined,
    remoteSessionId: null,
    workspaceKey: "/work/repo",
    cliSlashCommandNames: new Set(),
    modelSelectionView: null,
    sharedSettings: undefined,
    gitService: {} as never,
    submission: null,
    dispatchCommand: async () => ({ status: "accepted", commandId: "c1" }) as CommandAck,
  });
  assert.equal(withAttachments, "blocked");
  assert.equal(toastCalls.at(-1), "/moa does not take attachments.");

  const remoteBoost = await dispatchMultiAgentSendCommand({
    text: "/boost ship feature",
    hasAttachments: false,
    sessionId: "sess-1",
    workspacePath: "/work/repo",
    workspaceIdentity: "remote:ssh-host:/work/repo",
    remoteSessionId: "rem-1",
    workspaceKey: "remote:ssh-host:/work/repo",
    cliSlashCommandNames: new Set(),
    modelSelectionView: null,
    sharedSettings: undefined,
    gitService: {} as never,
    submission: null,
    dispatchCommand: async () => ({ status: "accepted", commandId: "c1" }) as CommandAck,
  });
  assert.equal(remoteBoost, "blocked");
  assert.equal(toastCalls.at(-1), "Boost needs a local Git project.");

  const cliShadowed = await dispatchMultiAgentSendCommand({
    text: "/boost ship feature",
    hasAttachments: false,
    sessionId: "sess-1",
    workspacePath: "/work/repo",
    workspaceIdentity: undefined,
    remoteSessionId: null,
    workspaceKey: "/work/repo",
    cliSlashCommandNames: new Set(["boost"]),
    modelSelectionView: null,
    sharedSettings: undefined,
    gitService: {} as never,
    submission: null,
    dispatchCommand: async () => ({ status: "accepted", commandId: "c1" }) as CommandAck,
  });
  assert.equal(cliShadowed, null);
});

test("dispatchDraftSessionSend promotes prewarmed session once and skips prewarm for temporary drafts", async () => {
  const dispatched: Array<{
    type: CommandType;
    payload: Record<string, unknown>;
    targetSessionId: string | null;
  }> = [];
  const createdSessions: string[] = [];
  let promoted = false;

  const submission = {
    mode: "build",
    planEnabled: false,
    modelSelection: { providerId: "local", modelId: "m1" },
  } as SessionPaneSendSubmission;
  const draftConfig = {
    provider: "local",
    model: "m1",
    thought: "default",
    mode: "build",
    planEnabled: false,
    modelSelection: { providerId: "local", modelId: "m1" },
  } as unknown as SessionPaneDraftConfig;

  const dispatchCommand: SessionPaneDispatchCommand = async (type, payload, targetSessionId) => {
    dispatched.push({ type, payload, targetSessionId });
    if (type === "createSession") {
      return {
        status: "accepted",
        commandId: "cmd-create",
        result: { type: "createSession", sessionId: "created-temp-1" },
      } as unknown as CommandAck;
    }
    return { status: "accepted", commandId: "cmd-send" } as unknown as CommandAck;
  };

  await dispatchDraftSessionSend({
    effectiveText: "hello prewarm",
    createSourceAtSend: "user" as never,
    submission,
    slashCommand: null,
    readyAttachments: [],
    heldQueueDisposition: undefined,
    expectedHeldQueueItemIds: undefined,
    groupedDraftTaskAtSend: null,
    workspaceKey: "remote:host-a:/repo",
    appFollowupMode: undefined,
    draftConfigRef: { current: draftConfig },
    temporaryDraftRef: { current: false },
    prewarmBindingRef: {
      current: {
        sessionId: "prewarm-1",
        beginPromotion: () => true,
        promote: () => {
          promoted = true;
        },
        discard: () => {},
      },
    },
    withTurnToolWithholding: (payload) => ({ ...payload, toolDisallowlist: ["Bash"] }),
    dispatchSlashCommand: async () => false,
    dispatchCommand,
    handleDraftSessionCreated: (id) => createdSessions.push(id),
  });

  assert.equal(promoted, true);
  assert.deepEqual(createdSessions, ["prewarm-1"]);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]?.type, "sendText");
  assert.equal(dispatched[0]?.targetSessionId, "prewarm-1");
  assert.deepEqual(dispatched[0]?.payload.toolDisallowlist, ["Bash"]);

  // Temporary draft must bypass prewarm even if a prewarm binding exists, and preserve remote workspaceKey.
  dispatched.length = 0;
  createdSessions.length = 0;
  let prewarmTouched = false;
  await dispatchDraftSessionSend({
    effectiveText: "temporary hello",
    createSourceAtSend: "user" as never,
    submission,
    slashCommand: null,
    readyAttachments: [],
    heldQueueDisposition: undefined,
    expectedHeldQueueItemIds: undefined,
    groupedDraftTaskAtSend: null,
    workspaceKey: "remote:host-a:/repo",
    appFollowupMode: undefined,
    draftConfigRef: { current: draftConfig },
    temporaryDraftRef: { current: true },
    prewarmBindingRef: {
      current: {
        sessionId: "prewarm-should-not-promote",
        beginPromotion: () => {
          prewarmTouched = true;
          return true;
        },
        promote: () => {},
        discard: () => {},
      },
    },
    withTurnToolWithholding: (payload) => payload,
    dispatchSlashCommand: async () => false,
    dispatchCommand,
    handleDraftSessionCreated: (id) => createdSessions.push(id),
  });

  assert.equal(prewarmTouched, false);
  assert.deepEqual(createdSessions, ["created-temp-1"]);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]?.type, "createSession");
  assert.equal(dispatched[0]?.payload.workspaceId, "remote:host-a:/repo");
});
