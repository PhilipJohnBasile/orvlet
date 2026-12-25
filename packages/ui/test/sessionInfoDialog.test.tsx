// specs/model-cost-and-budgets.md "/session": one local panel with where the task is stored, its ID,
// message counts, tokens and cost. The agent's side (messageCounts and storagePath from the real
// protocol agent) is covered by apps/orvlet-cli/packages/bootstrap/test/v4-turn-data-queries.test.ts.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sessionInfoDialog.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletTaskTokenUsageResult } from "@orvlet/shared";
import { summarizeRecordedCosts } from "@orvlet/shared/model-cost";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { Event } from "@orvlet/rpc";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { useRemoteWorkspaceSessionStore } from "../src/store/remoteWorkspaceSessionStore.js";
import { SessionInfoDetails, SessionInfoDialog } from "../src/task-cost/SessionInfoDialog.js";
import { parseV4VisibleSlashCommand } from "../src/v4/slashCommands.js";
import { describeProviderEndpoint, type EndpointProviderFacts } from "../src/lib/servingModelEndpoints.js";
import type { SessionStorageFacts } from "../src/task-cost/sessionStorageDisclosure.js";

const usage: OrvletTaskTokenUsageResult = {
  sessionId: "sess_1234",
  totalTokens: 1650,
  inputTokens: 1200,
  outputTokens: 450,
  reasoningTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 300,
  modelRequestCount: 4,
  modelErrorCount: 0,
  inputBaselineBySource: {},
  models: [
    { providerId: "cloud", modelId: "priced", requestCount: 3, inputTokens: 1000, cacheReadTokens: 300, outputTokens: 400, costUsd: 0.0125, unpricedTokens: 0 },
    { providerId: "local", modelId: "free", requestCount: 1, inputTokens: 200, cacheReadTokens: 0, outputTokens: 50, costUsd: null, unpricedTokens: 250 },
  ],
  messageCounts: { user: 2, assistant: 5 },
  storagePath: "/Users/me/.orvlet/cli/sessions.sqlite",
};

test("/session is a local command without arguments", () => {
  assert.deepEqual(parseV4VisibleSlashCommand("/session"), { kind: "session", displayText: "/session" });
  assert.equal(parseV4VisibleSlashCommand("/session notes"), null, "with text it goes to the model");
  assert.equal(parseV4VisibleSlashCommand("/session", [{}]), null);
});

test("the panel shows where the task is stored, its ID, messages, tokens and cost", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = (props: Partial<React.ComponentProps<typeof SessionInfoDetails>>) =>
    act(async () =>
      root.render(
        <OrvletIntlProvider>
          <SessionInfoDetails
            taskId="sess_1234"
            usage={usage}
            summary={summarizeRecordedCosts(usage.models!)}
            loading={false}
            error={null}
            contextWindow={{ usedTokens: 5200, maxTokens: 32768 }}
            {...props}
          />
        </OrvletIntlProvider>,
      ),
    );
  try {
    await render({});
    const value = (key: string) =>
      container.querySelector(`[data-session-info-value="${key}"]`)?.textContent ?? null;
    assert.equal(value("storage"), "/Users/me/.orvlet/cli/sessions.sqlite");
    assert.equal(value("id"), "sess_1234");
    assert.equal(value("messages"), "7 (2 from you, 5 from the assistant)");
    assert.equal(
      value("tokens"),
      "1,200 input (300 cached), 450 output in 4 requestsContext window: 5,200 of 32,768 in use",
    );
    assert.equal(value("cost"), "≥ $0.0125", "a partly unpriced task shows ≥");
    assert.ok(container.querySelector('[data-session-info-copy="storage"]'));
    assert.ok(container.querySelector('[data-session-info-copy="id"]'));

    // A remote workspace's database is on the remote host, and the label says so.
    await render({ remote: true });
    assert.equal(value("storage"), "On the remote host: /Users/me/.orvlet/cli/sessions.sqlite");

    // An older host without the new facts shows — instead of guessing.
    const { messageCounts: _counts, storagePath: _path, ...older } = usage;
    await render({ usage: older });
    assert.equal(value("messages"), "—");
    assert.equal(value("storage"), "—");
    assert.equal(container.querySelector('[data-session-info-copy="storage"]'), null);

    await render({ taskId: null });
    assert.match(container.textContent ?? "", /not saved yet/u);
    await render({ usage: null, error: "host offline" });
    assert.match(container.textContent ?? "", /Could not read this task's details: host offline/u);
  } finally {
    await act(async () => root.unmount());
  }
});

// specs/model-cost-and-budgets.md "/session", "Model requests" and "Work offline"; specs/offline-mode.md
// "Private inference on this Mac": where each serving model's requests went, from this Mac's
// provider settings, and this Mac's Work offline setting.
type Provider = EndpointProviderFacts;
const providers: Provider[] = [
  { providerId: "local", providerName: "llama.cpp", config: { api: { baseUrl: "http://127.0.0.1:52011/v1" } } },
  { providerId: "cloud", providerName: "Example Cloud", config: { api: { baseUrl: "https://api.example.com/v1" } } },
  { providerId: "lan", providerName: "Studio Mac", config: { api: { baseUrl: "http://192.168.1.20:11434/v1" } } },
  {
    providerId: "gateway",
    providerName: "Gateway",
    config: { api: { baseUrl: "http://127.0.0.1:4000/v1", privacyFilter: { endpointLocality: "remote" } } },
  },
  { providerId: "engine", providerName: "Orvlet Engine", templateId: "orvlet-engine", config: { api: { baseUrl: "http://127.0.0.1:0/v1" } } },
];
const servedBy = (providerId: string, modelId: string, requestCount: number) => ({
  providerId,
  modelId,
  requestCount,
  inputTokens: 10,
  cacheReadTokens: 0,
  outputTokens: 5,
  costUsd: null,
  unpricedTokens: 15,
});

test("endpoint descriptions follow the privacy filter's locality rules", () => {
  const at = (baseUrl: string | null, extra: Partial<Provider> = {}) =>
    describeProviderEndpoint({ providerId: "p", config: { api: { baseUrl } }, ...extra });
  assert.deepEqual(at("http://127.0.0.1:52011/v1"), { kind: "this-mac", address: "127.0.0.1:52011" });
  assert.deepEqual(at("http://localhost:8080/v1"), { kind: "this-mac", address: "localhost:8080" });
  assert.deepEqual(at("http://[::1]:8080/v1"), { kind: "this-mac", address: "[::1]:8080" });
  assert.deepEqual(at("http://0.0.0.0:8080/v1"), { kind: "this-mac", address: "0.0.0.0:8080" }, "Work offline's rule");
  assert.deepEqual(at("http://[::ffff:127.0.0.1]:8080/v1"), { kind: "this-mac", address: "[::ffff:7f00:1]:8080" });
  assert.deepEqual(at("http://10.0.0.5:1234/v1"), { kind: "local-network", address: "10.0.0.5:1234" });
  assert.deepEqual(at("http://studio.local:1234/v1"), { kind: "local-network", address: "studio.local:1234" });
  assert.deepEqual(at("https://api.example.com/v1"), { kind: "cloud", address: "api.example.com" });
  assert.deepEqual(at("http://localhost.example.com/v1"), { kind: "cloud", address: "localhost.example.com" }, "a look-alike name is not local");
  assert.deepEqual(at("http://203.0.113.9:8080/v1"), { kind: "cloud", address: "203.0.113.9" });
  assert.deepEqual(
    at("http://192.168.1.2:4000/v1", { config: { api: { baseUrl: "http://192.168.1.2:4000/v1", privacyFilter: { endpointLocality: "remote" } } } }),
    { kind: "cloud-through-local", address: "192.168.1.2:4000" },
  );
  assert.deepEqual(
    describeProviderEndpoint({ providerId: "p", config: { api: { baseUrl: "https://api.example.com/v1", privacyFilter: { endpointLocality: "remote" } } } }),
    { kind: "cloud", address: "api.example.com" },
  );
  assert.deepEqual(at("http://127.0.0.1:0/v1"), { kind: "engine", address: null }, "the engine's placeholder address");
  assert.deepEqual(at(null), { kind: "unknown", address: null });
  assert.deepEqual(at("unix:///tmp/model.sock"), { kind: "unknown", address: null });
});

test("Model requests names every serving model and where its requests went", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const withModels: OrvletTaskTokenUsageResult = {
    ...usage,
    models: [
      servedBy("local", "llama-3.2-1b", 3),
      servedBy("cloud", "big", 1),
      servedBy("lan", "qwen", 2),
      servedBy("gateway", "routed", 4),
      servedBy("engine", "gemma", 5),
      servedBy("gone", "old", 6),
    ],
  };
  const render = (props: Partial<React.ComponentProps<typeof SessionInfoDetails>>) =>
    act(async () =>
      root.render(
        <OrvletIntlProvider>
          <SessionInfoDetails
            taskId="sess_1234"
            usage={withModels}
            summary={null}
            loading={false}
            error={null}
            providers={providers}
            workOffline
            {...props}
          />
        </OrvletIntlProvider>,
      ),
    );
  const lines = () =>
    [...container.querySelectorAll("[data-session-info-model]")].map((element) => ({
      provider: element.getAttribute("data-provider-id"),
      kind: element.getAttribute("data-endpoint-kind"),
      text: element.textContent,
    }));
  const value = (key: string) => container.querySelector(`[data-session-info-value="${key}"]`)?.textContent ?? null;
  try {
    await render({});
    assert.deepEqual(lines(), [
      { provider: "local", kind: "this-mac", text: "llama.cpp · llama-3.2-1b · 3 requestsOn this Mac (127.0.0.1:52011)" },
      { provider: "cloud", kind: "cloud", text: "Example Cloud · big · 1 requestCloud (api.example.com)" },
      { provider: "lan", kind: "local-network", text: "Studio Mac · qwen · 2 requestsOn your local network (192.168.1.20:11434)" },
      { provider: "gateway", kind: "cloud-through-local", text: "Gateway · routed · 4 requestsCloud, through 127.0.0.1:4000" },
      { provider: "engine", kind: "engine", text: "Orvlet Engine · gemma · 5 requestsOn this Mac (Orvlet Engine)" },
      { provider: "gone", kind: "not-configured", text: "gone · old · 6 requestsNot configured on this Mac" },
    ]);
    assert.equal(
      value("offline"),
      "On. Connections that leave this Mac are blocked and recorded in Settings → Privacy & network.",
    );
    assert.doesNotMatch(value("models") ?? "", /subagents/u, "no child agents, no note");

    // A local-only task lists only its local model.
    await render({ usage: { ...usage, models: [servedBy("local", "llama-3.2-1b", 2)] } });
    assert.deepEqual(lines().map((line) => [line.provider, line.kind]), [["local", "this-mac"]]);

    // A remote workspace's requests were made by the remote host: no locality is claimed.
    await render({ remote: true });
    assert.ok(lines().every((line) => line.kind === "remote-host" && line.text?.endsWith("Sent by the remote host")));
    assert.ok(lines().every((line) => !/On this Mac|Cloud/u.test(line.text ?? "")));

    // This Mac's provider settings are loading, or could not be read: nothing is guessed.
    await render({ providers: "loading" });
    assert.ok(lines().every((line) => line.kind === "pending" && line.text?.endsWith("Loading...")));
    await render({ providers: "unavailable" });
    assert.ok(lines().every((line) => line.kind === "unknown" && line.text?.endsWith("Endpoint unknown")));

    // Child agents may use other models; the row says so.
    await render({
      usage: {
        ...withModels,
        agents: [
          { sessionId: "sess_1234", parentSessionId: null, depth: 0, agentType: "main", requestCount: 3, inputTokens: 1, cacheReadTokens: 0, outputTokens: 1, costUsd: null, unpricedTokens: 2 },
          { sessionId: "sess_child", parentSessionId: "sess_1234", depth: 1, agentType: "subagent", requestCount: 1, inputTokens: 1, cacheReadTokens: 0, outputTokens: 1, costUsd: null, unpricedTokens: 2 },
        ],
      },
    });
    assert.match(value("models") ?? "", /Requests of this task's own agent\. Its subagents may use other models\./u);

    // No recorded request, an older host without models, and Work offline off or unknown.
    await render({ usage: { ...usage, models: [] }, workOffline: false });
    assert.equal(value("models"), "No model requests are recorded for this task. Usage records are kept for 30 days.");
    assert.equal(value("offline"), "Off. Connections that leave this Mac are not blocked.");
    const { models: _models, ...older } = usage;
    await render({ usage: older, workOffline: null });
    assert.equal(value("models"), "—");
    assert.equal(value("offline"), "—");
  } finally {
    await act(async () => root.unmount());
  }
});

// The dialog reads where requests went and Work offline from this Mac (the base, local-Host
// services), never from the services of whatever tab is active.
function hostServices(input: {
  baseUrl: string;
  offlineMode: boolean;
  models: OrvletTaskTokenUsageResult["models"];
  autoArchiveDays?: number;
  encrypted?: boolean;
}) {
  return {
    orvletTaskService: {
      async getTaskTokenUsage() {
        return { ...usage, models: input.models };
      },
    },
    providerSettingsService: {
      onDidChange: Event.None,
      async getView() {
        return {
          revision: 1,
          providers: [
            { providerId: "local", providerName: "llama.cpp", templateId: "llama-cpp", effectiveConfig: { api: { baseUrl: input.baseUrl } }, models: [] },
          ],
        };
      },
    },
    settingService: {
      async get() {
        return {
          offlineMode: input.offlineMode,
          taskAutoArchiveEnabled: input.autoArchiveDays !== undefined,
          taskAutoArchiveOlderThanDays: input.autoArchiveDays,
        };
      },
    },
    encryptedStorageService: {
      onDidChangeStatus: Event.None,
      async getStatus() {
        return { mode: input.encrypted ? "encrypted" : "plaintext", encryptTitles: false, keyAvailable: true, conversion: null };
      },
    },
  } as unknown as IServiceAccessor;
}

test("the open dialog shows this Mac's endpoint for each serving model and its Work offline state", async () => {
  const container = testDom.window.document.getElementById("root")!;
  let root = createRoot(container);
  const thisMac = hostServices({ baseUrl: "http://127.0.0.1:52011/v1", offlineMode: true, models: [servedBy("local", "llama-3.2-1b", 2)] });
  // Another Host's services in the context (a remote tab): its provider and setting must not answer for this Mac.
  const other = hostServices({
    baseUrl: "https://api.example.com/v1",
    offlineMode: false,
    models: [servedBy("local", "llama-3.2-1b", 2)],
    autoArchiveDays: 3,
    encrypted: true,
  });
  const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  const mount = (context: IServiceAccessor) =>
    act(async () =>
      root.render(
        <PlatformProvider platform={{} as IPlatformService}>
          <ServiceProvider services={context}>
            <TabStoreProvider>
              <OrvletIntlProvider>
                <SessionInfoDialog open onOpenChange={() => {}} workspacePath="/project" taskId="sess_1234" />
              </OrvletIntlProvider>
            </TabStoreProvider>
          </ServiceProvider>
        </PlatformProvider>,
      ),
    );
  const document = testDom.window.document;
  const value = (key: string) => document.querySelector(`[data-session-info-value="${key}"]`)?.textContent ?? null;
  try {
    useRemoteWorkspaceSessionStore.setState({ baseServices: null, sessionsById: {}, sessionIdByWorkspacePath: {}, sessionIdByWorkspaceIdentity: {} });
    await mount(thisMac);
    await flush();
    const line = document.querySelector("[data-session-info-model]");
    assert.equal(line?.getAttribute("data-endpoint-kind"), "this-mac");
    assert.equal(line?.textContent, "llama.cpp · llama-3.2-1b · 2 requestsOn this Mac (127.0.0.1:52011)");
    assert.equal(document.querySelectorAll("[data-session-info-model]").length, 1);
    assert.match(value("offline") ?? "", /^On\. Connections that leave this Mac are blocked/u);
    assert.match(value("retention") ?? "", /^Kept on this Mac until you delete the task\. .*Auto-archive is off\./u);
    assert.match(value("encryption") ?? "", /^Off\. The task database and model input\/output records are not encrypted/u);

    await act(async () => root.unmount());
    root = createRoot(container);
    useRemoteWorkspaceSessionStore.setState({ baseServices: thisMac });
    await mount(other);
    await flush();
    assert.equal(document.querySelector("[data-session-info-model]")?.getAttribute("data-endpoint-kind"), "this-mac");
    assert.match(document.querySelector("[data-session-info-model]")?.textContent ?? "", /On this Mac \(127\.0\.0\.1:52011\)$/u);
    assert.match(value("offline") ?? "", /^On\./u, "this Mac's setting, not the other Host's");
    assert.match(value("retention") ?? "", /Auto-archive is off\./u, "this Mac's auto-archive, not the other Host's");
    assert.match(value("encryption") ?? "", /^Off\./u, "this Mac's encryption, not the other Host's");
  } finally {
    await act(async () => root.unmount());
    useRemoteWorkspaceSessionStore.setState({ baseServices: null });
  }
});

// specs/model-cost-and-budgets.md "/session", "Retention" and "Encryption": how this Mac keeps and
// encrypts the task's transcript and model input/output records (row 1357, acceptance 2).
test("Retention and Encryption name this Mac's configured transcript retention and encryption", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const plain: SessionStorageFacts = {
    temporary: false,
    autoArchiveDays: null,
    modelIoFullRetention: false,
    encryption: { mode: "plaintext", encryptTitles: false, keyAvailable: true, conversion: null },
  };
  const render = (props: Partial<React.ComponentProps<typeof SessionInfoDetails>>) =>
    act(async () =>
      root.render(
        <OrvletIntlProvider>
          <SessionInfoDetails taskId="sess_1234" usage={usage} summary={null} loading={false} error={null} storage={plain} {...props} />
        </OrvletIntlProvider>,
      ),
    );
  const value = (key: string) => container.querySelector(`[data-session-info-value="${key}"]`)?.textContent ?? null;
  const label = (key: string) => container.querySelector(`[data-session-info-row="${key}"] dt`)?.textContent ?? null;
  try {
    await render({});
    assert.equal(label("retention"), "Retention");
    assert.equal(label("encryption"), "Encryption");
    assert.equal(
      value("retention"),
      "Kept on this Mac until you delete the task. Nothing deletes it automatically. Auto-archive is off. " +
        "Model input/output records are compacted and size-limited; packaged builds keep them only for the three most recent sessions.",
    );
    assert.equal(
      value("encryption"),
      "Off. The task database and model input/output records are not encrypted by Orvlet; FileVault protects them if it is on.",
    );

    await render({ storage: { ...plain, autoArchiveDays: 14, modelIoFullRetention: true } });
    assert.match(value("retention") ?? "", /Auto-archive moves it to Archived 14 days after its last change; archiving does not delete it\./u);
    assert.match(value("retention") ?? "", /kept in full, without size limits or automatic deletion/u);

    await render({ storage: { ...plain, temporary: true } });
    assert.equal(
      value("retention"),
      "Temporary chat. Its messages and model input/output records are deleted from this Mac when you close it.",
    );

    const encrypted = (status: Partial<Exclude<SessionStorageFacts["encryption"], null | "unavailable">>) => ({
      ...plain,
      encryption: { mode: "encrypted" as const, encryptTitles: false, keyAvailable: true, conversion: null, ...status },
    });
    await render({ storage: encrypted({}) });
    assert.equal(
      value("encryption"),
      "On. In the task database at its default location, messages, tool calls and results, prompt history, queued input and to-dos " +
        "are encrypted on this Mac (AES-256-GCM, with a key protected by your Keychain), and so are stored attachment and tool-result " +
        "files; task titles are not. " +
        "Not encrypted: IDs, dates, workspace paths, model and provider names, token usage, settings, collections and permission rules; goals, code change summaries (diffs), subagent labels, automations and their prompts, workflow journals and runs, model rooms, task outputs and publishing records, suggested tasks, chapter pins and historical off-peak task prompts, project memories and logs; the artifact version store and review comments unless Encrypt artifacts and review comments is on; large tool outputs the model reads by path; cached copies of image, PDF and video attachments, which user-started storage cleanup removes after 24 hours; and a task database at a custom location, which is not converted." +
        " Model input/output records are not encrypted.",
    );
    await render({ storage: encrypted({ encryptTitles: true }) });
    assert.match(value("encryption") ?? "", /^On\. In the task database at its default location, .* and so are stored attachment and tool-result files and task titles\. Not encrypted: /u);
    await render({ storage: encrypted({ keyAvailable: false }) });
    assert.match(value("encryption") ?? "", /^On, but the key is unavailable\./u);
    await render({
      storage: encrypted({ conversion: { direction: "encrypt", running: true, done: 3, total: 10, step: "rows" } }),
    });
    assert.match(value("encryption") ?? "", /^Encrypting existing tasks… 3 of 10 Until it finishes, some stored values may be in either form\./u);

    // Unknown here: a remote workspace says the remote host sets it; no service or no settings shows —.
    await render({ remote: true });
    assert.equal(value("retention"), "Set by the remote host.");
    assert.equal(value("encryption"), "Set by the remote host.");
    await render({ storage: { ...plain, encryption: "unavailable" } });
    assert.equal(value("encryption"), "—");
    await render({ storage: { ...plain, encryption: null } });
    assert.equal(value("encryption"), "Loading...");
    await render({ storage: null });
    assert.equal(value("retention"), "—");
    assert.equal(value("encryption"), "—");
  } finally {
    await act(async () => root.unmount());
  }
});
