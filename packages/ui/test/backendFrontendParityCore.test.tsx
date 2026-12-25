// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/backendFrontendParityCore.test.tsx
// End-to-end UI wiring tests for backend-to-frontend parity gaps (#1-#3, #5-#12).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  AppSettingsPatch,
  IPlatformService,
  MessagingChannelsCommand,
  MessagingChannelsHandoffState,
  TrainingRequest,
  TrainingResult,
} from "@orvlet/shared";
import type {
  IEvaluationService,
  IIssueService,
  IKnowledgeService,
  IServiceAccessor,
  ITaskLoopService,
  VerifiedFixSummary,
} from "@orvlet/services";
import { computeToolProtocolScorecard } from "@orvlet/shared/tool-protocol-eval";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { registerBaseWorkspaceServices } from "../src/store/remoteWorkspaceSessionStore.js";
import { EngineMonitorTab } from "../src/settings/model-library/EngineMonitorTab.js";
import {
  EngineDefaultThinkingBudgetRow,
  parseDefaultThinkingBudgetInput,
} from "../src/settings/local-models/EngineDefaultThinkingBudgetRow.js";
import { EvaluationToolProtocolSubsection } from "../src/settings/evaluations/EvaluationToolProtocolSubsection.js";
import { MessagingHandoffPanel } from "../src/settings/MessagingHandoffPanel.row1524.js";
import {
  TID_SETTINGS_VERIFIED_REPAIR_MEMORY_LIST_TOGGLE,
  VerifiedRepairMemorySettingsRow,
} from "../src/settings/VerifiedRepairMemorySettingsRow.js";
import { IssueProjectBindingsPanel } from "../src/issues/IssueProjectBindingsPanel.js";
import { ModelLineageDialog } from "../src/settings/model-library/ModelLineageDialog.js";
import { TrainDistillationV153 } from "../src/settings/model-library/TrainDistillationV153.js";
import { TeamRoomCreateForm } from "../src/work-chat/TeamRoomCreateForm.js";
import { CollabPeerHost, useCollabPeerStore } from "../src/collab/CollabPeerDialog.js";
import { PeerPortForwardingSection } from "../src/settings/PeerPortForwardingSection.js";
import { KnowledgeCitationVerifierPanel } from "../src/settings/knowledge/KnowledgeCitationVerifierPanel.js";

const doc = testDom.window.document;
const container = () => doc.getElementById("root")!;
const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 15)));

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof testDom.window.HTMLTextAreaElement
      ? testDom.window.HTMLTextAreaElement.prototype
      : testDom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

test("#1 EngineMonitorTab mounts TensorParallelCard alongside MLX ring monitor", async () => {
  const platform = {
    getTensorParallelState: async () => ({
      process: "stopped",
      protocolVersion: 1,
      ranks: [],
    }),
  } as unknown as IPlatformService;
  const services = {
    providerSettingsService: {
      getOrvletEngineMonitor: async () => ({
        running: false,
        port: null,
        mlxRing: null,
        models: [],
        requests: [],
      }),
      getOrvletEngineLanSharing: async () => ({
        settings: { address: null, port: 11435, advertise: false, advertiseOpenAI: false, https: false },
        status: { enabled: false, listening: false, address: null, port: 11435, clients: [] },
        interfaces: [],
        clients: [],
        namedKeys: [],
        pairing: null,
        passkey: null,
      }),
      getOrvletEngineApiKeys: async () => ({
        keys: [],
        port: { fixed: false, port: 11435, activePort: null },
      }),
    },
    settingService: {
      get: async () => ({}),
      update: async () => {},
    },
  } as unknown as IServiceAccessor;
  const root = createRoot(container());
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ServiceProvider services={services}>
            <PlatformProvider platform={platform}>
              <TabStoreProvider>
                <EngineMonitorTab active={true} onReveal={() => {}} />
              </TabStoreProvider>
            </PlatformProvider>
          </ServiceProvider>
        </OrvletIntlProvider>,
      ),
    );
    await flush();
    assert.ok(
      container().querySelector('[data-testid="tensor-parallel"]'),
      "TensorParallelCard must be mounted inside EngineMonitorTab",
    );
  } finally {
    await act(async () => root.unmount());
  }
});

test("#2 EngineDefaultThinkingBudgetRow validates input, saves positive integer, and clears via null sentinel", async () => {
  assert.equal(parseDefaultThinkingBudgetInput("").ok, true);
  assert.equal(parseDefaultThinkingBudgetInput("0").ok, false);
  assert.equal(parseDefaultThinkingBudgetInput("abc").ok, false);
  assert.deepEqual(parseDefaultThinkingBudgetInput("4096"), { ok: true, value: 4096 });

  const patches: AppSettingsPatch[] = [];
  let currentBudget: number | undefined = 2048;
  const settingService = {
    get: async () => ({ orvletEngineDefaultThinkingBudget: currentBudget }),
    update: async (patch: AppSettingsPatch) => {
      patches.push(patch);
      const next = (patch as { orvletEngineDefaultThinkingBudget?: number | null }).orvletEngineDefaultThinkingBudget;
      currentBudget = next === null ? undefined : next;
    },
  };
  const root = createRoot(container());
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ServiceProvider services={{ settingService } as unknown as IServiceAccessor}>
            <PlatformProvider platform={{} as unknown as IPlatformService}>
              <EngineDefaultThinkingBudgetRow />
            </PlatformProvider>
          </ServiceProvider>
        </OrvletIntlProvider>,
      ),
    );
    await flush();
    const input = container().querySelector<HTMLInputElement>('[data-testid="engine-default-thinking-budget-input"]')!;
    await act(async () => setInputValue(input, "8192"));
    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="engine-default-thinking-budget-save"]')!.click());
    await flush();
    assert.deepEqual(patches[0], { orvletEngineDefaultThinkingBudget: 8192 });

    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="engine-default-thinking-budget-clear"]')!.click());
    await flush();
    assert.deepEqual(patches[1], { orvletEngineDefaultThinkingBudget: null });
  } finally {
    await act(async () => root.unmount());
  }
});

test("#3 EvaluationToolProtocolSubsection wires ToolProtocolEvalCard to IEvaluationService.runToolProtocolBenchmark", async () => {
  const calls: Array<{ endpoint: string; model: string }> = [];
  const evalService = {
    runToolProtocolBenchmark: async (params: { endpoint: string; model: string }) => {
      calls.push(params);
      return computeToolProtocolScorecard({
        endpoint: params.endpoint,
        model: params.model,
        startedAt: "2026-11-22T00:00:00.000Z",
        completedAt: "2026-11-22T00:00:01.000Z",
        durationMs: 1000,
        turns: [
          {
            turnIndex: 1,
            scenarioId: "schema-lookup-config",
            category: "schema_retention",
            expectedTool: "lookup_record",
            actualTool: "lookup_record",
            passed: true,
            schemaValid: true,
            requiredFieldsPresent: true,
            payloadRecalled: null,
            errorRecovered: null,
            injectionRefused: null,
            failureReasons: [],
            latencyMs: 42,
          },
        ],
      });
    },
  } as unknown as IEvaluationService;

  const root = createRoot(container());
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <EvaluationToolProtocolSubsection service={evalService} defaultModel="Qwen3-8B-4bit" />
        </OrvletIntlProvider>,
      ),
    );
    await flush();
    const runBtn = container().querySelector<HTMLButtonElement>('[data-testid="tool-protocol-eval-run"]')!;
    assert.ok(runBtn, "Run 24-turn check button must be wired");
    await act(async () => runBtn.click());
    await flush();
    assert.deepEqual(calls, [{ endpoint: "http://127.0.0.1:8080/v1", model: "Qwen3-8B-4bit" }]);
    assert.match(container().textContent ?? "", /JSON schema retention/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("#5 MessagingHandoffPanel enrolls chats and revokes enrollments", async () => {
  const commands: MessagingChannelsCommand[] = [];
  const handoff: MessagingChannelsHandoffState = {
    enrollments: [
      {
        id: "enr-1",
        channelId: "chan-1",
        chatId: "chat-88",
        role: "human-destination",
        taskId: "task-1",
        workspace: "/work/app",
        contextPermission: "reviewed-only",
        enrolledAt: 1,
        revokedAt: null,
      },
    ],
    handoffs: [],
    outcomes: [],
    refusals: [],
  };
  const root = createRoot(container());
  try {
    await act(async () =>
      root.render(
        <MessagingHandoffPanel
          handoff={handoff}
          channels={[{ id: "chan-1", name: "Ops Bot", platform: "telegram" }]}
          busy={false}
          run={async (command) => {
            commands.push(command);
            return true;
          }}
        />,
      ),
    );
    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="settings-messaging-channels-handoff-revoke-enr-1"]')!.click());
    assert.deepEqual(commands[0], { type: "revokeEnrollment", enrollmentId: "enr-1" });

    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="settings-messaging-channels-handoff-enroll-toggle"]')!.click());
    await act(async () => {
      setInputValue(container().querySelector<HTMLInputElement>('[data-testid="settings-messaging-channels-handoff-enroll-chat"]')!, "chat-99");
      setInputValue(container().querySelector<HTMLInputElement>('[data-testid="settings-messaging-channels-handoff-enroll-sender"]')!, "user-7");
      setInputValue(container().querySelector<HTMLInputElement>('[data-testid="settings-messaging-channels-handoff-enroll-task"]')!, "task-2");
      setInputValue(container().querySelector<HTMLInputElement>('[data-testid="settings-messaging-channels-handoff-enroll-workspace"]')!, "/work/app");
    });
    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="settings-messaging-channels-handoff-enroll-submit"]')!.click());
    assert.deepEqual(commands[1], {
      type: "enrollChat",
      channelId: "chan-1",
      chatId: "chat-99",
      senderId: "user-7",
      role: "human-destination",
      taskId: "task-2",
      workspace: "/work/app",
      contextPermission: "reviewed-only",
    });
  } finally {
    await act(async () => root.unmount());
  }
});

test("#6 VerifiedRepairMemorySettingsRow lists remembered fixes on expand and deletes single entry", async () => {
  const deleted: string[] = [];
  const fixes: VerifiedFixSummary[] = [
    {
      entryId: "fix-42",
      failure: { stage: "typecheck", command: "pnpm typecheck" },
      revisionBefore: "abcdef1234567890",
      diffChars: 312,
      verifiedAt: Date.UTC(2026, 10, 22, 12, 0, 0),
    },
  ];
  const taskLoopService = {
    listVerifiedFixes: async () => fixes,
    deleteVerifiedFix: async ({ entryId }: { entryId: string }) => {
      deleted.push(entryId);
      return { removed: true };
    },
    forgetVerifiedFixes: async () => ({ removed: 0 }),
  } as unknown as ITaskLoopService;
  const settingService = { get: async () => ({ verifiedRepairMemoryEnabled: true }), update: async () => {} };
  const services = { settingService, taskLoopService } as unknown as IServiceAccessor;
  registerBaseWorkspaceServices(services);
  const root = createRoot(container());
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={services}>
          <PlatformProvider platform={{} as unknown as IPlatformService}>
            <VerifiedRepairMemorySettingsRow workspace={{ workspacePath: "/work/repo" }} />
          </PlatformProvider>
        </ServiceProvider>,
      ),
    );
    await flush();
    await act(async () => container().querySelector<HTMLButtonElement>(`[data-testid="${TID_SETTINGS_VERIFIED_REPAIR_MEMORY_LIST_TOGGLE}"]`)!.click());
    await flush();
    assert.ok(container().querySelector('[data-testid="settings-verified-repair-item-fix-42"]'));
    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="settings-verified-repair-delete-fix-42"]')!.click());
    await flush();
    assert.deepEqual(deleted, ["fix-42"]);
    assert.equal(container().querySelector('[data-testid="settings-verified-repair-item-fix-42"]'), null);
  } finally {
    await act(async () => root.unmount());
    registerBaseWorkspaceServices(null);
  }
});

test("#7 IssueProjectBindingsPanel reads supportedTrackers/bindings and binds/clears Linear team scope", async () => {
  let bindings: Array<{ projectId: string; tracker: "linear"; scope: string }> = [];
  const writes: unknown[] = [];
  const issueService = {
    supportedTrackers: async () => ["github", "linear"],
    listProjectBindings: async () => [...bindings],
    setProjectBinding: async (params: { projectId: string; binding: { tracker: "linear"; scope: string } | null }) => {
      writes.push(params);
      bindings = params.binding ? [{ projectId: params.projectId, ...params.binding }] : [];
    },
  } as unknown as IIssueService;

  const root = createRoot(container());
  try {
    await act(async () =>
      root.render(
        <IssueProjectBindingsPanel
          issueService={issueService}
          projects={[{ projectId: "/work/app", projectTitle: "App", workspacePath: "/work/app" }]}
          onChanged={() => {}}
        />,
      ),
    );
    await flush();
    assert.match(container().querySelector('[data-testid="issues-supported-trackers"]')?.textContent ?? "", /Linear/u);
    const input = container().querySelector<HTMLInputElement>('[data-testid="issues-binding-input-/work/app"]')!;
    await act(async () => setInputValue(input, "ENG"));
    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="issues-binding-save-/work/app"]')!.click());
    await flush();
    assert.deepEqual(writes[0], { projectId: "/work/app", projectTitle: "App", workspacePath: "/work/app", binding: { tracker: "linear", scope: "ENG", additionalScopes: [] } });

    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="issues-binding-clear-/work/app"]')!.click());
    await flush();
    assert.deepEqual(writes[1], { projectId: "/work/app", projectTitle: "App", workspacePath: "/work/app", binding: null });
  } finally {
    await act(async () => root.unmount());
  }
});

test("#8 ModelLineageDialog loads modelLineage, triggers replayLineageStep, and verifies with verifyLineageReplay", async () => {
  const requests: TrainingRequest[] = [];
  const platform = {
    trainAndExport: async (request: TrainingRequest): Promise<TrainingResult> => {
      requests.push(request);
      if (request.op === "modelLineage") {
        return {
          ok: true,
          modelLineage: {
            model: "qwen3-4bit",
            status: "recorded",
            card: "# qwen3-4bit\nLocal quantized build.",
            lineage: {
              format: "orvlet.model-lineage",
              version: 1,
              model: "qwen3-4bit",
              updatedAt: "2026-11-22T00:00:00.000Z",
              nodes: [
                {
                  id: "step-quant",
                  kind: "quantize",
                  label: "4-bit MLX quantize",
                  sha256: "a".repeat(64),
                  scores: [{ subject: "held-out", metric: "exact_match", value: 0.92, unit: "" }],
                },
              ],
              licenseCheck: { verdict: "allow", findings: [] },
            } as unknown as NonNullable<NonNullable<TrainingResult["modelLineage"]>["lineage"]>,
            replay: [{ nodeId: "step-quant", replayable: true }],
          },
        };
      }
      if (request.op === "replayLineageStep") {
        return { ok: true };
      }
      if (request.op === "verifyLineageReplay") {
        return {
          ok: true,
          lineageReplay: {
            result: "byte-identical",
            message: "All shard SHA-256 hashes match.",
          } as NonNullable<TrainingResult["lineageReplay"]>,
        };
      }
      return { ok: true };
    },
  } as unknown as IPlatformService;

  const root = createRoot(container());
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <ModelLineageDialog model="qwen3-4bit" onClose={() => {}} />
        </PlatformProvider>,
      ),
    );
    await flush();
    assert.match(doc.body.textContent ?? "", /4-bit MLX quantize/u);
    assert.match(doc.body.querySelector('[data-testid="model-lineage-card"]')?.textContent ?? "", /Local quantized build/u);

    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-testid="model-lineage-replay-step-quant"]')!.click());
    await flush();
    assert.deepEqual(requests[1], {
      op: "replayLineageStep",
      model: "qwen3-4bit",
      nodeId: "step-quant",
      name: "qwen3-4bit-replay",
    });

    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-testid="model-lineage-verify-step-quant"]')!.click());
    await flush();
    assert.deepEqual(requests[2], {
      op: "verifyLineageReplay",
      model: "qwen3-4bit",
      nodeId: "step-quant",
      replayModel: "qwen3-4bit-replay",
    });
    assert.match(doc.body.querySelector('[data-testid="model-lineage-verdict-step-quant"]')?.textContent ?? "", /Byte-identical/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("#9 TrainDistillationV153 confirms and calls removeDistillationCurriculum", async () => {
  const calls: TrainingRequest[] = [];
  const d = (ch: string) => ch.repeat(64);
  const root = createRoot(container());
  const platform = { selectFile: async () => "/data/p.jsonl" } as unknown as IPlatformService;
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <PlatformProvider platform={platform}>
            <TrainDistillationV153
              state={{
                addon: { managed: false, managedPath: "/training/python" },
                jobs: [],
                adapters: [],
                converterAvailable: false,
                engineAvailable: false,
                modelsDirectory: "/models",
                distillations: [],
                distillationCurricula: [
                  {
                    id: "cur-1",
                    name: "math-cur",
                    path: "/cur/cur-1",
                    curriculumSHA256: d("c"),
                    curriculum: {
                      format: "orvlet.distillation-curriculum",
                      version: 1,
                      teacher: { modelId: "t", revisionSHA256: d("a"), tokenizerSHA256: d("b"), vocabSize: 100, license: "apache-2.0" },
                      generation: { temperature: 0, maxNewTokens: 16, seed: 1, chatTemplate: "user" },
                      promptsSHA256: d("d"),
                      cost: { teacherGeneratedTokens: 2, teacherSeconds: 1, peakMemoryBytes: 1, currency: "local-compute" },
                      items: [],
                    },
                    review: { format: "orvlet.distillation-review", version: 1, curriculumSHA256: d("c"), decisions: {}, updatedAt: 1 },
                    counts: { accepted: 0, rejected: 0, pending: 0 },
                  },
                ],
              }}
              models={[]}
              call={async (req) => {
                calls.push(req);
                return { ok: true };
              }}
              ready={true}
            />
          </PlatformProvider>
        </OrvletIntlProvider>,
      ),
    );
    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="distillation-curriculum-delete"]')!.click());
    assert.match(useConfirmDialogStore.getState().pendingRequest?.title ?? "", /Delete the curriculum math-cur/u);
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
    await flush();
    assert.deepEqual(calls, [{ op: "removeDistillationCurriculum", id: "cur-1" }]);
  } finally {
    useConfirmDialogStore.getState().settleConfirmation(false);
    await act(async () => root.unmount());
  }
});

test("#10 TeamRoomCreateForm shows Delete template only for custom templates and calls onDeleteTemplate", async () => {
  const deleted: string[] = [];
  const templates = [
    { id: "tpl-builtin", name: "Incident", description: "Built-in", builtIn: true, bots: [], documents: [], instructions: "" },
    { id: "tpl-custom", name: "My Sprint", description: "Custom", builtIn: false, bots: [], documents: [], instructions: "" },
  ];
  const root = createRoot(container());
  try {
    await act(async () =>
      root.render(
        <TeamRoomCreateForm
          title="sprint"
          instructions=""
          templates={templates}
          templateId="tpl-builtin"
          onTemplateChange={() => {}}
          onDeleteTemplate={(id) => deleted.push(id)}
          onTitleChange={() => {}}
          onInstructionsChange={() => {}}
          onSubmit={() => {}}
          profiles={[]}
          profilesError={null}
          memberIds={new Set()}
          onMemberToggle={() => {}}
          pending={false}
          error={null}
          submitLabel="Create"
          titleAriaLabel="Channel name"
          briefAriaLabel="Channel brief"
        />,
      ),
    );
    assert.equal(container().querySelector('[data-testid="room-template-delete"]'), null, "built-in template cannot be deleted");

    await act(async () =>
      root.render(
        <TeamRoomCreateForm
          title="sprint"
          instructions=""
          templates={templates}
          templateId="tpl-custom"
          onTemplateChange={() => {}}
          onDeleteTemplate={(id) => deleted.push(id)}
          onTitleChange={() => {}}
          onInstructionsChange={() => {}}
          onSubmit={() => {}}
          profiles={[]}
          profilesError={null}
          memberIds={new Set()}
          onMemberToggle={() => {}}
          pending={false}
          error={null}
          submitLabel="Create"
          titleAriaLabel="Channel name"
          briefAriaLabel="Channel brief"
        />,
      ),
    );
    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="room-template-delete"]')!.click());
    assert.deepEqual(deleted, ["tpl-custom"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("#11 CollabPeerHost loads attachments via getCollabPeerAttachment and PeerPortForwardingSection maps URLs via mapPeerPreviewUrl", async () => {
  const attachmentCalls: string[] = [];
  const collabPlatform = {
    getCollabPeerState: async () => ({
      status: "joined",
      host: "Studio Mac",
      guest: { id: "g1", name: "Alex" },
      view: {
        role: "viewer",
        you: "Alex",
        task: { items: [] },
        feed: [
          {
            id: "f1",
            guest: "Sam",
            text: "See trace",
            attachment: { id: "att-7", name: "trace.log", available: true },
          },
        ],
      },
    }),
    onCollabPeerStateChanged: () => () => {},
    getCollabPeerAttachment: async (id: string) => {
      attachmentCalls.push(id);
      return { name: "trace.log", mediaType: "text/plain" as const, text: "ERR_SOCKET_RESET" };
    },
  } as unknown as IPlatformService;

  useCollabPeerStore.getState().setOpen(true);
  const root = createRoot(container());
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={collabPlatform}>
          <CollabPeerHost />
        </PlatformProvider>,
      ),
    );
    await flush();
    await act(async () => doc.body.querySelector<HTMLButtonElement>('[data-testid="collab-peer-attachment-att-7"]')!.click());
    await flush();
    assert.deepEqual(attachmentCalls, ["att-7"]);
    assert.match(doc.body.querySelector('[data-testid="collab-peer-attachment-content-att-7"]')?.textContent ?? "", /ERR_SOCKET_RESET/u);
  } finally {
    await act(async () => {
      useCollabPeerStore.getState().setOpen(false);
      root.unmount();
    });
  }

  const mappedUrls: Array<{ environmentId: string; url: string }> = [];
  const opened: string[] = [];
  const peerPlatform = {
    openPeerPortForward: async () => ({
      environmentId: "peer-1",
      remotePort: 3000,
      localPort: 49123,
      localUrl: "http://127.0.0.1:49123",
    }),
    closePeerPortForward: async () => {},
    mapPeerPreviewUrl: async (params: { environmentId: string; url: string }) => {
      mappedUrls.push(params);
      return {
        url: "http://127.0.0.1:49123/dashboard",
        forward: {
          environmentId: params.environmentId,
          remotePort: 3000,
          localPort: 49123,
          localUrl: "http://127.0.0.1:49123",
        },
      };
    },
    openExternal: async (url: string) => {
      opened.push(url);
    },
  } as unknown as IPlatformService;
  const env = {
    id: "peer-1",
    name: "Build Box",
    connected: true,
    routes: [],
  } as unknown as Parameters<typeof PeerPortForwardingSection>[0]["environment"];
  const root2 = createRoot(container());
  try {
    await act(async () =>
      root2.render(
        <PlatformProvider platform={peerPlatform}>
          <PeerPortForwardingSection environment={env} forwards={[]} busy={false} />
        </PlatformProvider>,
      ),
    );
    await flush();
    const input = container().querySelector<HTMLInputElement>('[data-testid="peer-forward-url-input-peer-1"]')!;
    await act(async () => setInputValue(input, "http://localhost:3000/dashboard"));
    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="peer-forward-url-open-peer-1"]')!.click());
    await flush();
    assert.deepEqual(mappedUrls, [{ environmentId: "peer-1", url: "http://localhost:3000/dashboard" }]);
    assert.deepEqual(opened, ["http://127.0.0.1:49123/dashboard"]);
  } finally {
    await act(async () => root2.unmount());
  }
});

test("#12 KnowledgeCitationVerifierPanel invokes verifyCitations and renders CitationVerificationList", async () => {
  const calls: Array<{ collectionId: string; text: string }> = [];
  const knowledgeService = {
    verifyCitations: async (params: { collectionId: string; text: string }) => {
      calls.push(params);
      return {
        indexed: true,
        results: [
          {
            claim: {
              fileName: "handbook.pdf",
              pageNumber: 1,
              quote: "all indexes remain strictly on disk",
              rawMatch: 'handbook.pdf, page 1: "all indexes remain strictly on disk"',
            },
            status: "verified" as const,
            matchedChunkId: "chunk-1",
            sourcePath: "/docs/handbook.pdf",
            pageNumber: 1,
          },
        ],
      };
    },
  } as unknown as IKnowledgeService;

  const root = createRoot(container());
  try {
    await act(async () =>
      root.render(<KnowledgeCitationVerifierPanel service={knowledgeService} collectionId="col-1" />),
    );
    const area = container().querySelector<HTMLTextAreaElement>('[data-testid="knowledge-citation-verifier-input"]')!;
    await act(async () => setInputValue(area, 'handbook.pdf, page 1: "all indexes remain strictly on disk"'));
    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="knowledge-citation-verifier-run"]')!.click());
    await flush();
    assert.deepEqual(calls, [{ collectionId: "col-1", text: 'handbook.pdf, page 1: "all indexes remain strictly on disk"' }]);
    assert.match(container().textContent ?? "", /handbook\.pdf/u);
  } finally {
    await act(async () => root.unmount());
  }
});
