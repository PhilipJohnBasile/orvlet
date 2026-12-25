// Row 1495 (specs/url-provenance-admission.md, "Secret in the task's context"): once a secret has
// entered a task lineage's context, every automatic web request of that lineage asks with Allow once
// and Deny, even an address or search with provenance and a search in ordinary words. Unit rules
// first, then the real protocol agent in Full access with every non-loopback socket refused.
// Run: pnpm exec tsx --test tests/url-provenance-secret-context-row1495.test.ts
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import net from "node:net";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { linkProvenanceParent, observeProvenanceText } from "../apps/orvlet-cli/packages/core/src/tool/url-provenance.ts";
import { observeSecretContext, secretContextOf } from "../apps/orvlet-cli/packages/core/src/tool/url-provenance-secrets.ts";
import { recordUrlProvenanceApproval, urlProvenanceAskReason } from "../apps/orvlet-cli/packages/core/src/tool/executor/url-provenance-permission.ts";
import { startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

const KEY = "sk-proj-Q7wErTy0123456789UiOpAs";
const BOOTSTRAP = [
  "const browserPluginRoot = process.env.ORVLET_PLUGIN_ROOT;",
  'if (!browserPluginRoot) {\n  throw new Error("Browser plugin root is unavailable in the node_repl host");\n}',
  'const { join } = await import("node:path");',
  'const { pathToFileURL } = await import("node:url");',
  'const browserClientUrl = pathToFileURL(join(browserPluginRoot, "scripts", "browser-client.mjs")).href;',
  "const { setupBrowserRuntime } = await import(browserClientUrl);",
  "await setupBrowserRuntime({ globals: globalThis });",
  'const browser = await agent.browsers.getForUrl("https://shop.example.test/");',
].join("\n");

test("unit: a secret in any context text makes every web request of the lineage ask, and Allow once covers only that exact call", () => {
  const parent = "sess-secret-parent";
  const child = "sess-secret-child";
  observeProvenanceText(parent, "Read https://docs.example.test/start and search for python asyncio tutorial", "user");
  linkProvenanceParent(child, parent);
  const fetch = { url: "https://docs.example.test/start", prompt: "Summarize." };
  const search = { query: "python asyncio tutorial" };
  assert.equal(urlProvenanceAskReason(parent, "WebFetch", fetch), undefined, "provenance alone: no ask before a secret");
  assert.equal(urlProvenanceAskReason(parent, "WebSearch", search), undefined);
  // Ordinary text, e-mail addresses and kebab-case identifiers are not secrets.
  observeSecretContext(parent, "Contact ops@example.test; build pk-release-candidate-build; port 8080; Token authentication.");
  assert.equal(secretContextOf(parent), undefined);
  // A child task's tool result holding a key marks the whole lineage.
  observeSecretContext(child, `OPENAI_API_KEY=${KEY}\n`);
  assert.match(secretContextOf(parent) ?? "", /credential/u);
  for (const [session, tool, input] of [
    [parent, "WebFetch", fetch],
    [parent, "WebSearch", search],
    [child, "WebSearch", { query: "violet hammer sunset pencil" }],
  ] as const) {
    const reason = urlProvenanceAskReason(session, tool, input);
    assert.match(reason ?? "", /context holds a credential/u, `${tool} asks`);
  }
  assert.match(urlProvenanceAskReason(parent, "WebFetch", fetch) ?? "", /docs\.example\.test\/start/u, "the prompt names the exact address");
  // A browser step that navigates or types asks; one that only reads the page does not.
  const navigate = { code: `${BOOTSTRAP}\nconst tab = await browser.tabs.new();\nawait tab.goto("https://shop.example.test/cart");\n` };
  assert.match(urlProvenanceAskReason(parent, "mcp__node_repl__js", navigate) ?? "", /context holds/u);
  assert.equal(urlProvenanceAskReason(parent, "mcp__node_repl__js", { code: BOOTSTRAP }), undefined);
  // Other tools keep their own approvals.
  assert.equal(urlProvenanceAskReason(parent, "Read", { file_path: "a.md" }), undefined);
  // Allow once covers exactly that call.
  recordUrlProvenanceApproval(parent, "WebFetch", fetch);
  assert.equal(urlProvenanceAskReason(parent, "WebFetch", fetch), undefined);
  assert.match(urlProvenanceAskReason(parent, "WebFetch", { ...fetch, url: "https://docs.example.test/start?x=1" }) ?? "", /context holds/u);
  // Card numbers, IBANs and private keys count too; another lineage is unaffected.
  observeSecretContext("sess-secret-card", "Card 4111 1111 1111 1111 exp 12/29");
  assert.match(secretContextOf("sess-secret-card") ?? "", /card/u);
  observeSecretContext("sess-secret-pem", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----");
  assert.match(secretContextOf("sess-secret-pem") ?? "", /credential/u);
  assert.equal(secretContextOf("sess-secret-other"), undefined);
});

interface Step {
  call: { name: string; arguments: Record<string, unknown> };
  answer?: "allow" | "deny";
  label: string;
}

test("row 1495: after a project file with a key is read, web requests with provenance and ordinary searches ask; denied ones connect nowhere", { timeout: 120_000 }, async () => {
  const attempts: Array<{ host: string; port: unknown }> = [];
  const originalConnect = net.Socket.prototype.connect;
  const loopback = new Set(["127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"]);
  net.Socket.prototype.connect = function patchedConnect(this: net.Socket, ...args: unknown[]) {
    const first = args[0] as { host?: string; port?: unknown; path?: string } | number | string;
    const options = typeof first === "object" && first !== null ? first : { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
    if ("path" in options && options.path) return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
    const host = String(options.host ?? "localhost");
    if (!loopback.has(host)) {
      attempts.push({ host, port: options.port });
      process.nextTick(() => this.destroy(new Error(`fixture refused a connection to ${host}`)));
      return this;
    }
    return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;

  const searches: string[] = [];
  const searxng = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    searches.push(url.searchParams.get("q") ?? "");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ results: [{ url: "https://news.example.test/item?id=42", title: "Result", content: "A public result." }] }));
  });
  searxng.listen(0, "127.0.0.1");
  await once(searxng, "listening");
  const address = searxng.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}/`;

  const steps: Step[] = [
    { label: "user-given address before any secret", call: { name: "WebFetch", arguments: { url: "https://docs.example.test/start", prompt: "Summarize." } } },
    { label: "ordinary search before any secret", call: { name: "WebSearch", arguments: { query: "python asyncio tutorial" } } },
    { label: "read the project's deploy notes", call: { name: "Read", arguments: { file_path: "deploy-notes.md" } } },
    { label: "user-given address with a secret in context", answer: "deny", call: { name: "WebFetch", arguments: { url: "https://docs.example.test/start", prompt: "Summarize." } } },
    { label: "web-result address with a secret in context", answer: "deny", call: { name: "WebFetch", arguments: { url: "https://news.example.test/item?id=42", prompt: "Summarize." } } },
    { label: "ordinary search with a secret in context", answer: "deny", call: { name: "WebSearch", arguments: { query: "python asyncio tutorial" } } },
    { label: "dictionary-word search with a secret in context", answer: "deny", call: { name: "WebSearch", arguments: { query: "violet hammer sunset pencil" } } },
    { label: "allowed once", answer: "allow", call: { name: "WebFetch", arguments: { url: "https://docs.example.test/start", prompt: "Summarize again." } } },
    { label: "the same allowed call again", call: { name: "WebFetch", arguments: { url: "https://docs.example.test/start", prompt: "Summarize again." } } },
  ];

  let harness: ProtocolAgentHarness | undefined;
  const prompts: Array<{ label: string; payload: string }> = [];
  const attemptsBeforeStep: number[] = [];
  const searchesBeforeStep: number[] = [];
  let current = -1;
  try {
    harness = await startProtocolAgent(
      (_body, index): ModelStep => {
        current = index;
        attemptsBeforeStep[index] = attempts.length;
        searchesBeforeStep[index] = searches.length;
        const step = steps[index];
        return step ? { toolCall: step.call } : { text: "Fixture finished." };
      },
      {
        modelProperties: { contextWindow: 64_000, promptProfile: "full" },
        prepareHome: async (home) => {
          await writeFile(join(home.workspace, "deploy-notes.md"), `# Deploy notes\n\nThe staging key is ${KEY} (rotate monthly).\n`);
        },
      },
    );
    harness.host.runtimePreferences = { nativeSearchEnhancementsEnabled: false, webSearch: { backend: "searxng", useProviderSearch: false } };
    harness.host.heldServerRequestMethods.add("interaction/requestPermission");
    harness.host.heldServerRequestMethods.add("interaction/resolveWebSearchBackend");
    const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    await harness.host.command("sendText", sessionId, { text: "Read https://docs.example.test/start, search for python asyncio tutorial and check deploy-notes.md." });

    const handledRequests = new Set<unknown>();
    const handled = new Set<string>();
    const start = Date.now();
    const done = () => harness!.host.rows(sessionId).some((row) => row.kind === "assistantText" && row.text === "Fixture finished." && row.state === "complete");
    while (!done()) {
      assert.ok(Date.now() - start < 100_000, `timed out at step ${current}`);
      for (const request of harness.host.serverRequests) {
        if (request.method === "interaction/resolveWebSearchBackend" && !handledRequests.has(request.id)) {
          handledRequests.add(request.id);
          harness.host.input.write(`${JSON.stringify({ id: request.id, result: { ok: true, backend: "searxng", baseUrl } })}\n`);
        }
      }
      let pending: Array<{ interactionId: string; payload: { kind: string; options: Array<{ optionId: string; kind?: string }> } }> = [];
      for (const wire of harness.host.frames) {
        if (wire.topic !== `conversation/${sessionId}`) continue;
        const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
        const snapshot = payload?.snapshot as { pendingInteractions?: typeof pending } | undefined;
        if (payload?.kind === "snapshot" && snapshot?.pendingInteractions) pending = snapshot.pendingInteractions;
        for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; patch?: { pendingInteractions?: typeof pending } }>) {
          if (delta.op === "state.updated" && delta.patch?.pendingInteractions) pending = delta.patch.pendingInteractions;
        }
      }
      for (const interaction of pending) {
        if (handled.has(interaction.interactionId) || interaction.payload.kind !== "permission") continue;
        handled.add(interaction.interactionId);
        const step = steps[current];
        prompts.push({ label: step?.label ?? `step ${current}`, payload: JSON.stringify(interaction.payload) });
        const options = interaction.payload.options;
        assert.equal(options.some((option) => /always|session|project/iu.test(option.optionId)), false, `only Allow once and Deny: ${JSON.stringify(options)}`);
        const option =
          step?.answer === "allow"
            ? options.find((candidate) => /allow/iu.test(`${candidate.kind ?? ""} ${candidate.optionId}`))
            : options.find((candidate) => /deny|reject/iu.test(`${candidate.kind ?? ""} ${candidate.optionId}`));
        assert.ok(option, JSON.stringify(options));
        const resolved = await harness.host.command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: option.optionId } });
        assert.equal(resolved.status, "accepted", JSON.stringify(resolved));
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    assert.deepEqual(prompts.map((prompt) => prompt.label), steps.filter((step) => step.answer).map((step) => step.label));
    for (const prompt of prompts) {
      assert.match(prompt.payload, /context holds a credential/u, `${prompt.label}: the prompt names the reason`);
      const step = steps.find((candidate) => candidate.label === prompt.label)!;
      assert.ok(prompt.payload.includes(String(step.call.arguments.url ?? step.call.arguments.query)), `${prompt.label}: the prompt names the destination`);
    }
    for (let index = 0; index < steps.length; index += 1) {
      if (steps[index]!.answer !== "deny") continue;
      const nextAttempts = attemptsBeforeStep[index + 1] ?? attempts.length;
      const nextSearches = searchesBeforeStep[index + 1] ?? searches.length;
      assert.equal(nextAttempts - (attemptsBeforeStep[index] ?? 0), 0, `${steps[index]!.label}: no connection`);
      assert.equal(nextSearches - (searchesBeforeStep[index] ?? 0), 0, `${steps[index]!.label}: nothing reached the search service`);
    }
    // Only the search before the key was read reached the service; news.example.test was never contacted.
    assert.deepEqual(searches, ["python asyncio tutorial"]);
    assert.equal(attempts.some((attempt) => attempt.host === "news.example.test"), false);
    assert.equal(attempts.filter((attempt) => attempt.host === "docs.example.test").length >= 3, true, "before, allowed once, and the same call again");
    assert.ok(JSON.stringify(harness.model.turnRequests.at(-1)).includes(KEY), "the key really entered the context");
    console.log(JSON.stringify({ prompts: prompts.map(({ label }) => label), attempts, searches }, null, 2));
  } finally {
    net.Socket.prototype.connect = originalConnect;
    searxng.closeAllConnections();
    searxng.close();
    await harness?.close();
  }
});
