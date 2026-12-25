import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  startProtocolAgent,
  type ModelStep,
  type ProtocolAgentHarness,
} from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

type Body = Record<string, unknown>;

function messages(body: Body): Array<{ role?: string; content?: unknown }> {
  return (body.messages as Array<{ role?: string; content?: unknown }> | undefined) ?? [];
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

test(
  "row 1382: the protocol agent enforces global and project domain policy when model filters are omitted",
  { timeout: 60_000 },
  async () => {
    const nativeFetch = globalThis.fetch;
    const blockedFetchAttempts: string[] = [];
    const nonLoopbackFetchAttempts: string[] = [];
    const previousEnvironment = new Map<string, string | undefined>();
    for (const key of [
      "HOME",
      "USERPROFILE",
      "ORVLET_DATA_BASE_DIR",
      "ORVLET_STORAGE_DIR",
      "ORVLET_SESSION_DB_PATH",
      "ORVLET_BUILTIN_PROVIDER_CONFIG_FILE",
      "ORVLET_PERSONAL_PROVIDER_CONFIG_FILE",
    ]) {
      previousEnvironment.set(key, process.env[key]);
    }

    const searchRequests: Array<{ method: string; url: string }> = [];
    const searxng = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      searchRequests.push({ method: request.method ?? "", url: url.toString() });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          query: url.searchParams.get("q"),
          results: [
            {
              url: "https://docs.allowed.example.test/policy",
              title: "Allowed result",
              content: "Allowed search snippet.",
            },
            {
              url: "https://news.blocked.example.test/item",
              title: "Project blocked result",
              content: "Must not reach the model.",
            },
            {
              url: "https://outside.example.test/item",
              title: "Outside global allow list",
              content: "Must not reach the model.",
            },
          ],
        }),
      );
    });
    searxng.listen(0, "127.0.0.1");
    await once(searxng, "listening");
    const address = searxng.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}/`;

    let harness: ProtocolAgentHarness | undefined;
    const modelToolCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
    try {
      harness = await startProtocolAgent(
        (_body, index): ModelStep => {
          if (index === 0) {
            const toolCall = { name: "WebSearch", arguments: { query: "row 1382 policy fixture" } };
            modelToolCalls.push(toolCall);
            return { toolCall };
          }
          if (index === 1) {
            const toolCall = {
              name: "WebFetch",
              arguments: {
                url: "https://news.blocked.example.test/private",
                prompt: "Summarize the page.",
              },
            };
            modelToolCalls.push(toolCall);
            return { toolCall };
          }
          return { text: "The project policy refused the blocked page." };
        },
        {
          modelProperties: { contextWindow: 32_000, promptProfile: "full" },
          prepareHome: async (home) => {
            await mkdir(join(home.workspace, ".orvlet"), { recursive: true });
            await writeFile(
              join(home.home, ".orvlet", "cli", "web-domains.json"),
              JSON.stringify({
                version: 1,
                allowedDomains: ["allowed.example.test", "blocked.example.test"],
              }),
            );
            await writeFile(
              join(home.workspace, ".orvlet", "web-domains.json"),
              JSON.stringify({ version: 1, blockedDomains: ["blocked.example.test"] }),
            );
          },
        },
      );

      // Count and fail any attempt to fetch the project-blocked destination. Local model and search
      // requests still use the native fetch implementation and stay on 127.0.0.1.
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.hostname === "news.blocked.example.test") {
          blockedFetchAttempts.push(url.toString());
          throw new Error("Fixture intercepted an unexpected request to the project-blocked host");
        }
        if (
          url.hostname !== "127.0.0.1" &&
          url.hostname !== "[::1]" &&
          url.hostname !== "localhost"
        ) {
          nonLoopbackFetchAttempts.push(url.toString());
          throw new Error("Fixture intercepted an unexpected non-loopback network request");
        }
        return nativeFetch(input, init);
      }) as typeof globalThis.fetch;

      harness.host.runtimePreferences = {
        nativeSearchEnhancementsEnabled: false,
        webSearch: { backend: "searxng", useProviderSearch: false },
      };
      harness.host.heldServerRequestMethods.add("interaction/requestPermission");
      harness.host.heldServerRequestMethods.add("interaction/resolveWebSearchBackend");

      const created = await harness.host.command("createSession", null, {
        workspaceId: harness.home.workspace,
        config: { mode: "yolo" },
      });
      assert.equal(created.status, "accepted", JSON.stringify(created));
      const sessionId = (created.result as { sessionId: string }).sessionId;
      await harness.host.subscribe(sessionId);
      await harness.host.command("sendText", sessionId, {
        text: "Search the configured source and attempt the blocked page.",
      });

      const handledServerRequests = new Set<unknown>();
      const handledInteractions = new Set<string>();
      const start = Date.now();
      const isDone = () =>
        harness!.host
          .rows(sessionId)
          .some(
            (row) =>
              row.kind === "assistantText" &&
              row.text === "The project policy refused the blocked page." &&
              row.state === "complete",
          );
      while (!isDone()) {
        assert.ok(
          Date.now() - start < 40_000,
          "protocol run timed out before the final model response",
        );

        for (const request of harness.host.serverRequests) {
          if (
            request.method === "interaction/resolveWebSearchBackend" &&
            !handledServerRequests.has(request.id)
          ) {
            handledServerRequests.add(request.id);
            harness.host.input.write(
              `${JSON.stringify({ id: request.id, result: { ok: true, backend: "searxng", baseUrl } })}\n`,
            );
          }
        }

        let pending: Array<{
          interactionId: string;
          payload: { kind: string; options: Array<{ optionId: string; kind?: string }> };
        }> = [];
        for (const wire of harness.host.frames) {
          if (wire.topic !== `conversation/${sessionId}`) continue;
          const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame
            ?.payload;
          const snapshot = payload?.snapshot as
            | { pendingInteractions?: typeof pending }
            | undefined;
          if (payload?.kind === "snapshot" && snapshot?.pendingInteractions)
            pending = snapshot.pendingInteractions;
          for (const delta of (payload?.deltas ?? []) as Array<{
            op?: string;
            patch?: { pendingInteractions?: typeof pending };
          }>) {
            if (delta.op === "state.updated" && delta.patch?.pendingInteractions)
              pending = delta.patch.pendingInteractions;
          }
        }
        for (const interaction of pending) {
          if (
            handledInteractions.has(interaction.interactionId) ||
            interaction.payload.kind !== "permission"
          )
            continue;
          handledInteractions.add(interaction.interactionId);
          const allowOnce = interaction.payload.options.find(
            (option) =>
              /allow/iu.test(`${option.kind ?? ""} ${option.optionId}`) &&
              !/always|full/iu.test(option.optionId),
          );
          assert.ok(allowOnce, JSON.stringify(interaction.payload.options));
          const resolved = await harness.host.command("resolveInteraction", sessionId, {
            interactionId: interaction.interactionId,
            answer: { optionId: allowOnce.optionId },
          });
          assert.equal(resolved.status, "accepted", JSON.stringify(resolved));
        }

        await new Promise((resolve) => setTimeout(resolve, 30));
      }

      const searchCall = harness.model.turnRequests[0];
      const searchResultCall = harness.model.turnRequests[1];
      const fetchResultCall = harness.model.turnRequests[2];
      assert.ok(
        searchCall && searchResultCall && fetchResultCall,
        "the model must receive all three real protocol turns",
      );
      const toolMessages = messages(searchResultCall).filter((message) => message.role === "tool");
      const searchToolResult = JSON.stringify(toolMessages);
      assert.match(searchToolResult, /https:\/\/docs\.allowed\.example\.test\/policy/u);
      assert.doesNotMatch(searchToolResult, /blocked\.example\.test|outside\.example\.test/u);
      assert.match(searchToolResult, /1 result was removed by the web domain policy/u);

      const fetchToolResult = JSON.stringify(
        messages(fetchResultCall).filter((message) => message.role === "tool"),
      );
      assert.match(
        fetchToolResult,
        /Blocked by the project web domain policy: news\.blocked\.example\.test/u,
      );
      assert.deepEqual(
        blockedFetchAttempts,
        [],
        "policy refusal must happen before the blocked host is contacted",
      );
      assert.deepEqual(
        nonLoopbackFetchAttempts,
        [],
        "the integrated fixture must not reach any external host",
      );

      assert.deepEqual(modelToolCalls, [
        { name: "WebSearch", arguments: { query: "row 1382 policy fixture" } },
        {
          name: "WebFetch",
          arguments: {
            url: "https://news.blocked.example.test/private",
            prompt: "Summarize the page.",
          },
        },
      ]);

      assert.equal(searchRequests.length, 1);
      assert.equal(searchRequests[0]?.method, "GET");
      assert.equal(
        new URL(searchRequests[0]!.url).searchParams.get("q"),
        "row 1382 policy fixture",
      );
      assert.ok(
        handledServerRequests.size >= 1,
        "the Host selected the configured SearXNG backend",
      );

      // The model tool calls above intentionally omit optional per-call filters. User and project
      // policy files, rather than model-supplied arguments, therefore decide the results.
      assert.deepEqual(
        harness.model.turnRequests.map((body) => {
          // The runtime may append a system-reminder user message (the capability hint) after a tool result; the turn's
          // own last message is the one before it.
          const last = messages(body)
            .filter((message) => !(message.role === "user" && String(typeof message.content === "string" ? message.content : JSON.stringify(message.content)).includes("<system-reminder>")))
            .at(-1);
          return last?.role;
        }),
        ["user", "tool", "tool"],
      );
    } finally {
      if (harness) await harness.close();
      await closeServer(searxng);
      globalThis.fetch = nativeFetch;
      for (const [key, value] of previousEnvironment) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  },
);
