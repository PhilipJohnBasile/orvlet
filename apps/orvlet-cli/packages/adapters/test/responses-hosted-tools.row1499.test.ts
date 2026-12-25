// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/responses-hosted-tools.row1499.test.ts
// Row 1499, specs/openai-responses-hosted-tools.md: the hosted-tool grant is derived only from an
// explicit `openai-responses` selection, and background responses are created, polled, resumed,
// cancelled and reported as expired against a loopback Responses protocol fixture server.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { runWithModelInvocationContext } from "@orvlet/contracts";
import { createResponsesBackgroundFetch, ResponsesBackgroundError } from "../src/model/responses-background-fetch.ts";
import { hostedToolAllowed, hostedToolsGrantOf, openAiHostedTool } from "../src/model/responses-hosted-tools.ts";

interface Stored {
  status: string;
  polls: number;
}

/** A loopback server speaking the background subset of the Responses API. */
async function fixtureServer(finishAfterPolls: number) {
  const responses = new Map<string, Stored>();
  const log: Array<{ method: string; path: string; body?: Record<string, unknown>; auth?: string }> = [];
  let next = 1;
  const body = (request: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let text = "";
      request.on("data", (chunk) => (text += chunk));
      request.on("end", () => resolve(text));
    });
  const server: Server = createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    const text = await body(request);
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    log.push({ method: request.method ?? "", path, ...(parsed ? { body: parsed } : {}), auth: request.headers.authorization });
    const send = (status: number, value: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    const final = (id: string, status: string) => ({
      id,
      object: "response",
      created_at: 1_760_000_000,
      model: "gpt-fixture",
      status,
      output: [
        { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "orvlet" } },
        {
          type: "message",
          id: "msg_1",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Orvlet is a desktop workbench.", annotations: [{ type: "url_citation", start_index: 0, end_index: 6, url: "https://example.invalid/orvlet", title: "Orvlet" }] }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 8 },
    });
    if (request.method === "POST" && path === "/v1/responses") {
      if (parsed?.background !== true || parsed.store !== true || parsed.stream !== false) return send(400, { error: { message: "expected background" } });
      const id = `resp_bg_${next++}`;
      responses.set(id, { status: "queued", polls: 0 });
      return send(200, { id, object: "response", status: "queued" });
    }
    const match = /^\/v1\/responses\/([^/]+)(\/cancel)?$/u.exec(path);
    const stored = match ? responses.get(decodeURIComponent(match[1]!)) : undefined;
    if (!match || !stored) return send(404, { error: { message: "No response found", code: "response_not_found" } });
    const id = decodeURIComponent(match[1]!);
    if (match[2]) {
      stored.status = "cancelled";
      return send(200, { id, status: "cancelled" });
    }
    stored.polls += 1;
    if (stored.status !== "cancelled") stored.status = stored.polls >= finishAfterPolls ? "completed" : "in_progress";
    return send(200, stored.status === "completed" ? final(id, "completed") : { id, status: stored.status });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { base, log, responses, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const post = (fetch: typeof globalThis.fetch, base: string, signal?: AbortSignal) =>
  fetch(`${base}/responses`, {
    method: "POST",
    headers: { authorization: "Bearer synthetic-row1499", "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-fixture", input: "What is Orvlet?", tools: [{ type: "web_search" }] }),
    ...(signal ? { signal } : {}),
  });

test("the grant comes only from an explicit selection on a Responses provider", () => {
  assert.equal(hostedToolsGrantOf({ type: "openai-chat-completions", hostedTools: { webSearch: true } }), undefined);
  assert.equal(hostedToolsGrantOf({ type: "openai-responses" }), undefined);
  assert.equal(hostedToolsGrantOf({ type: "openai-responses", hostedTools: { background: true } }), undefined, "background alone grants no tool");
  const grant = hostedToolsGrantOf({ type: "openai-responses", hostedTools: { webSearch: true, fileSearch: { vectorStoreIds: ["vs_1"] }, background: true } });
  assert.deepEqual(grant, { webSearch: true, fileSearch: { vectorStoreIds: ["vs_1"] }, background: true });
  assert.equal(hostedToolAllowed(grant, "web_search"), true);
  assert.equal(hostedToolAllowed(grant, "file_search"), true);
  assert.equal(hostedToolAllowed(grant, "code_interpreter"), false);
  assert.equal(hostedToolAllowed(grant, "image_generation"), false);
  assert.throws(() => openAiHostedTool({ kind: "file_search", vectorStoreIds: [] }), /at least one selected vector store/u);
  assert.equal((openAiHostedTool({ kind: "web_search" }) as { id?: string }).id, "openai.web_search");
  assert.equal((openAiHostedTool({ kind: "code_interpreter", fileIds: ["file-1"] }) as { id?: string }).id, "openai.code_interpreter");
  assert.throws(() => openAiHostedTool({ kind: "shell" }), /Unknown hosted tool/u);
});

test("a marked request runs in the background, is polled to completion and keeps its citation items", async (t) => {
  const server = await fixtureServer(3);
  t.after(server.close);
  const created: string[] = [];
  const statuses: string[] = [];
  const fetch = createResponsesBackgroundFetch(globalThis.fetch);
  const response = await runWithModelInvocationContext(
    { metadata: { responsesBackground: { onCreated: (id: string) => void created.push(id), onStatus: (_id: string, status: string) => void statuses.push(status), pollIntervalMs: 5 } } },
    () => post(fetch, server.base),
  );
  const json = (await response.json()) as { id: string; status: string; output: Array<{ type: string; content?: Array<{ annotations: unknown[] }> }> };
  assert.equal(json.status, "completed");
  assert.deepEqual(created, [json.id], "the id was reported before polling");
  assert.deepEqual(statuses, ["in_progress", "in_progress", "completed"]);
  assert.equal(json.output[0]!.type, "web_search_call");
  assert.deepEqual((json.output[1]!.content![0]!.annotations[0] as { url: string }).url, "https://example.invalid/orvlet");
  assert.deepEqual(server.log.map((entry) => `${entry.method} ${entry.path}`), ["POST /v1/responses", ...Array(3).fill(`GET /v1/responses/${json.id}`)]);
  assert.ok(server.log.every((entry) => entry.auth === "Bearer synthetic-row1499"), "polls carry the request's own credential");
});

test("an unmarked request is passed through unchanged", async (t) => {
  const server = await fixtureServer(1);
  t.after(server.close);
  const response = await post(createResponsesBackgroundFetch(globalThis.fetch), server.base);
  assert.equal(response.status, 400, "the fixture only accepts background requests, so the unchanged body is refused");
  assert.equal(server.log[0]!.body?.background, undefined);
});

test("a disconnect, then resume of the same id; a duplicate completion is the same final object", async (t) => {
  const server = await fixtureServer(4);
  t.after(server.close);
  const fetch = createResponsesBackgroundFetch(globalThis.fetch);
  let id = "";
  const controller = new AbortController();
  await assert.rejects(
    runWithModelInvocationContext(
      { metadata: { responsesBackground: { onCreated: (value: string) => void (id = value), onStatus: () => controller.abort(), pollIntervalMs: 5 } } },
      () => post(fetch, server.base, controller.signal),
    ),
  );
  // An aborted caller cancels the response it created.
  assert.equal(server.responses.get(id)?.status, "cancelled");

  // A second response, interrupted without cancelling (agent stopped), is resumed by id: no new POST.
  const server2 = await fixtureServer(3);
  t.after(server2.close);
  let id2 = "";
  await assert.rejects(
    runWithModelInvocationContext(
      { metadata: { responsesBackground: { onCreated: (value: string) => { id2 = value; throw new Error("agent stopped"); } } } },
      () => post(fetch, server2.base),
    ),
    /agent stopped/u,
  );
  const resume = () =>
    runWithModelInvocationContext({ metadata: { responsesBackground: { resumeResponseId: id2, pollIntervalMs: 5 } } }, () => post(fetch, server2.base));
  const first = (await (await resume()).json()) as { id: string; status: string };
  assert.equal(first.id, id2);
  assert.equal(first.status, "completed");
  assert.equal(server2.log.filter((entry) => entry.method === "POST").length, 1, "resume never creates a second response");
  const again = (await (await resume()).json()) as { id: string };
  assert.equal(again.id, id2, "a duplicate completion names the same response; the caller decides it was delivered");
});

test("a cancelled or expired response is reported and nothing is re-sent", async (t) => {
  const server = await fixtureServer(100);
  t.after(server.close);
  const fetch = createResponsesBackgroundFetch(globalThis.fetch);
  await assert.rejects(
    runWithModelInvocationContext({ metadata: { responsesBackground: { resumeResponseId: "resp_gone", pollIntervalMs: 5 } } }, () => post(fetch, server.base)),
    (error: unknown) => error instanceof ResponsesBackgroundError && error.reason === "expired" && /no longer available/u.test(error.message),
  );
  await assert.rejects(
    runWithModelInvocationContext({ metadata: { responsesBackground: { pollIntervalMs: 5, deadlineMs: 20 } } }, () => post(fetch, server.base)),
    (error: unknown) => error instanceof ResponsesBackgroundError && error.reason === "deadline",
  );
  assert.ok(server.log.some((entry) => entry.method === "POST" && entry.path.endsWith("/cancel")), "a missed deadline cancels the response");
  assert.equal(server.log.filter((entry) => entry.method === "POST" && entry.path === "/v1/responses").length, 1);
  await assert.rejects(
    runWithModelInvocationContext({ metadata: { responsesBackground: {} } }, () =>
      fetch(`${server.base}/responses`, { method: "POST", body: JSON.stringify({ stream: true }) }),
    ),
    (error: unknown) => error instanceof ResponsesBackgroundError && error.reason === "streaming",
  );
});
