// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU verification suite for row 3323: loopback MITM capture proxy with deep secret
// redaction & drift hashing, deterministic gated-SSE replay server across all 3 wire protocols,
// structured wire-request/tool-contract assertions, and CDP UI render benchmark CLI dry-run.
// Run with: pnpm exec tsx --test tests/e2e-harness/controlledReplayAndCapture.row3323.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { connect as tlsConnect } from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { redactSseTimeline } from "./network-capture-proxy.ts";
import {
  DEFAULT_CAPTURE_NO_PROXY,
  LOCAL_CAPTURE_TRACE_HEADER,
  REDACTION_PLACEHOLDER,
  armReplayGate,
  assertAllCapturedSecretsRedacted,
  assertExposedTools,
  assertFixtureConsumptionOrder,
  assertNoForbiddenHeaders,
  assertSystemPromptByteStability,
  assertToolResultPairing,
  buildAnthropicFixture,
  buildFixturesFromCaptureArtifact,
  buildOpenAIChatFixture,
  buildOpenAIResponsesFixture,
  buildProtocolReplayFixture,
  computeFixtureDigest,
  detectWireProtocol,
  fetchCapturedRequests,
  filterModelRequests,
  getLatestToolResultByCallId,
  getReplayGates,
  redactHeaders,
  redactJsonValue,
  redactTextSecrets,
  releaseReplayGate,
  resetReplayServer,
  startControlledReplayServer,
  startNetworkCaptureProxy,
  validateLeafCertificatePair,
  waitForReplayGate,
  type CapturedWireRequest,
  type NetworkCaptureArtifact,
} from "./index.ts";
import {
  CDP_METRIC_NAMES,
  aggregateMetricSamples,
  buildChromiumLaunchOptions,
  compareAggregatedMetrics,
  computeMetricDelta,
  median,
  parseCliArgs,
  percentile,
  runDryRunBenchmark,
} from "../../scripts/perf/ui-cdp-render-benchmark.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const BENCH_SCRIPT = resolve(REPO_ROOT, "scripts/perf/ui-cdp-render-benchmark.mjs");

async function httpProxyPost(
  proxyPort: number,
  targetUrl: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  const payload = JSON.stringify(body);
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: "POST",
        path: targetUrl,
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload, "utf8")),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolveReq({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.once("error", rejectReq);
    req.end(payload);
  });
}

async function httpsViaConnectProxy(
  proxyPort: number,
  caPem: string,
  targetHost: string,
  targetPath: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<{ statusCode: number; text: string }> {
  const connectRes = await new Promise<{ statusCode: number; socket: import("node:net").Socket }>((resolveConnect, rejectConnect) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port: proxyPort,
      method: "CONNECT",
      path: `${targetHost}:443`,
    });
    req.once("connect", (res, socket) => resolveConnect({ statusCode: res.statusCode ?? 0, socket }));
    req.once("error", rejectConnect);
    req.end();
  });
  assert.equal(connectRes.statusCode, 200, "CONNECT tunnel should succeed");

  const payload = JSON.stringify(body);
  return new Promise((resolveHttps, rejectHttps) => {
    const req = httpRequest(
      {
        createConnection: () =>
          tlsConnect({ socket: connectRes.socket, servername: targetHost, ca: caPem }),
        method: "POST",
        path: targetPath,
        headers: {
          host: targetHost,
          connection: "close",
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload, "utf8")),
          ...headers,
        },
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolveHttps({ statusCode: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.once("error", rejectHttps);
    req.end(payload);
  });
}

test("SSE timelines redact split secrets at every boundary without losing checkpoints", () => {
  const raw = 'data: {"text":"Bearer TESTONLY3323abcdef","api_key":"local-test-value","id":"sk-TESTONLY3323abcdef"}\n\n';
  const clean = redactTextSecrets(raw);
  assert.doesNotMatch(clean, /TESTONLY|local-test-value/u);
  const cases = [Array.from(raw), ...Array.from(raw, (_, i) => [raw.slice(0, i), "", raw.slice(i)])];
  for (const chunks of cases) {
    const rows = chunks.map((chunk, i) => ({ chunk, byteLength: Buffer.byteLength(chunk), delayMs: 1, offsetMs: i }));
    const result = redactSseTimeline(rows);
    assert.equal(result.map((entry) => entry.chunk).join(""), clean);
    assert.deepEqual(result.map(({ chunk: _, ...metadata }) => metadata), rows.map(({ chunk: _, ...metadata }) => metadata));
  }
});

test("network capture proxy enforces 127.0.0.1-only bind, zero vendor bypasses, and host allowlist", async () => {
  await assert.rejects(
    () => startNetworkCaptureProxy({ host: "0.0.0.0", enableTlsMitm: false }),
    /strictly to 127\.0\.0\.1/,
  );

  const proxy = await startNetworkCaptureProxy({ enableTlsMitm: false });
  try {
    assert.equal(proxy.host, "127.0.0.1");
    assert.equal(DEFAULT_CAPTURE_NO_PROXY, "localhost,127.0.0.1,::1");
    assert.equal(proxy.env.NO_PROXY, "localhost,127.0.0.1,::1");
    assert.equal(proxy.env.ORVLET_NO_PROXY, "localhost,127.0.0.1,::1");
    assert.equal(proxy.env.ORVLET_HTTP_PROXY, proxy.proxyUrl);

    const refused = await httpProxyPost(proxy.port, "http://disallowed.example.invalid/v1/messages", {}, { hello: true });
    assert.equal(refused.statusCode, 403);
    assert.ok(proxy.refusedHosts.includes("disallowed.example.invalid"));
  } finally {
    await proxy.stop();
  }
});

test("network capture proxy deep-redacts secrets in headers, JSON bodies, and SSE chunks + computes deterministic drift hash", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3323-capture-"));
  const artifactA = join(dir, "capture-a.json");
  const artifactB = join(dir, "capture-b.json");
  const secretBearer = "Bearer super-secret-bearer-token-987654321";
  const secretSk = "sk-ant-api03-verysecretvalue1234567890";
  const secretGh = "ghp_1234567890abcdefABCDEF1234567890";
  const secretJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzNDU2In0.signaturePayloadToken12345";

  const replay = await startControlledReplayServer({
    fixtures: [
      buildAnthropicFixture({
        id: "anth-stream-secret-echo",
        textChunks: [`Token echo ${secretSk} and `, `${secretGh} done.`],
        headers: { "set-cookie": "session=secret-cookie-value; HttpOnly" },
        required: false,
      }),
    ],
  });

  try {
    const captureOnce = async (artifactPath: string) => {
      const proxy = await startNetworkCaptureProxy({ artifactPath, enableTlsMitm: false });
      try {
        const res = await httpProxyPost(
          proxy.port,
          `${replay.baseUrl}/v1/messages`,
          {
            authorization: secretBearer,
            "x-api-key": secretSk,
            "api-key": "raw-api-key-value",
            cookie: "sid=secret-sid-cookie",
            "proxy-authorization": "Basic dXNlcjpwYXNzMTIzNDU=",
            "user-agent": "Orvlet/test",
            "x-title": "Orvlet@test",
          },
          {
            model: "claude-sonnet-fixture",
            stream: true,
            system: "Be concise.",
            messages: [
              {
                role: "user",
                content: `Use key ${secretSk}, gh ${secretGh}, jwt ${secretJwt}`,
              },
            ],
            nested: {
              apiKey: "nested-key-value",
              refresh_token: "nested-refresh-value",
              client_secret: "nested-client-secret",
              bearerNote: secretBearer,
            },
          },
        );
        assert.equal(res.statusCode, 200);
        await proxy.flush();
        return proxy.getArtifact();
      } finally {
        await proxy.stop();
      }
    };

    const first = await captureOnce(artifactA);
    const second = await captureOnce(artifactB);

    const diskJson = JSON.parse(await readFile(artifactA, "utf8")) as NetworkCaptureArtifact;
    assert.equal(diskJson.records.length, 1);
    const rec = diskJson.records[0]!;

    assert.equal(rec.requestHeaders.authorization, REDACTION_PLACEHOLDER);
    assert.equal(rec.requestHeaders["x-api-key"], REDACTION_PLACEHOLDER);
    assert.equal(rec.requestHeaders["api-key"], REDACTION_PLACEHOLDER);
    assert.equal(rec.requestHeaders.cookie, REDACTION_PLACEHOLDER);
    assert.equal(rec.requestHeaders["proxy-authorization"], REDACTION_PLACEHOLDER);
    assert.equal(rec.responseHeaders["set-cookie"], REDACTION_PLACEHOLDER);

    const diskRaw = await readFile(artifactA, "utf8");
    for (const secret of [
      "super-secret-bearer-token-987654321",
      secretSk,
      secretGh,
      secretJwt,
      "raw-api-key-value",
      "secret-sid-cookie",
      "secret-cookie-value",
      "nested-key-value",
      "nested-refresh-value",
      "nested-client-secret",
    ]) {
      assert.ok(!diskRaw.includes(secret), `Secret "${secret}" leaked into capture artifact on disk`);
    }
    assertAllCapturedSecretsRedacted(diskJson);

    assert.ok((rec.responseChunkTimeline?.length ?? 0) > 0, "Expected chunk-level SSE timeline entries");
    for (const entry of rec.responseChunkTimeline ?? []) {
      assert.equal(typeof entry.delayMs, "number");
      assert.equal(typeof entry.chunk, "string");
      assert.ok(!entry.chunk.includes(secretSk));
      assert.ok(!entry.chunk.includes(secretGh));
    }

    assert.equal(first.fixtureHash, second.fixtureHash, "Identical redacted traffic must hash identically across runs");
    assert.equal(first.fixtureHash, computeFixtureDigest(diskJson.records));

    const mutatedRecords: CapturedWireRequest[] = diskJson.records.map((r) => ({
      ...r,
      responseChunkTimeline: r.responseChunkTimeline?.map((c, idx) => (idx === 0 ? { ...c, chunk: `${c.chunk} DRIFT` } : c)),
    }));
    assert.notEqual(computeFixtureDigest(mutatedRecords), first.fixtureHash, "Fixture drift must change fixtureHash");

    // Verify captured artifact converts directly into replayable fixtures.
    const converted = buildFixturesFromCaptureArtifact(diskJson);
    assert.equal(converted.length, 1);
    const replayedFromCapture = await startControlledReplayServer({ fixtures: converted });
    try {
      const checkRes = await fetch(`${replayedFromCapture.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-fixture", stream: true, messages: [{ role: "user", content: "replay" }] }),
      });
      assert.equal(checkRes.status, 200);
      const replayText = await checkRes.text();
      assert.ok(replayText.includes("[redacted]"));
      await replayedFromCapture.stop({ assertClean: true });
    } catch (error) {
      await replayedFromCapture.stop();
      throw error;
    }
  } finally {
    await replay.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("network capture proxy terminates HTTPS CONNECT MITM on loopback, validates leaf cert, and strips x-orvlet-trace-id upstream", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3323-mitm-"));
  const caDir = join(dir, "ca");
  const replay = await startControlledReplayServer({
    fixtures: [
      buildAnthropicFixture({
        id: "mitm-anth",
        text: "Hello over MITM TLS",
        stream: false,
      }),
    ],
  });
  const proxy = await startNetworkCaptureProxy({
    caDir,
    artifactPath: join(dir, "mitm-capture.json"),
    enableTlsMitm: true,
    requestRedirects: [{ host: "api.loopback-mitm.test", targetUrl: replay.baseUrl }],
  });

  try {
    assert.ok(proxy.caCertPath, "CA certificate path should be created");
    assert.equal(proxy.env.ORVLET_AGENT_CA_CERT, proxy.caCertPath);
    const caPem = await readFile(proxy.caCertPath, "utf8");

    const response = await httpsViaConnectProxy(
      proxy.port,
      caPem,
      "api.loopback-mitm.test",
      "/v1/messages",
      {
        "x-api-key": "sk-ant-mitm-secret-99999999",
        "user-agent": "Orvlet/test",
        "x-title": "Orvlet@test",
        [LOCAL_CAPTURE_TRACE_HEADER]: "local-trace-abc",
      },
      { model: "claude-sonnet-fixture", stream: false, messages: [{ role: "user", content: "hi" }] },
    );
    assert.equal(response.statusCode, 200);
    assert.ok(response.text.includes("Hello over MITM TLS"));

    const leafValid = await validateLeafCertificatePair(
      join(caDir, "leaf-api.loopback-mitm.test.pem"),
      join(caDir, "leaf-api.loopback-mitm.test.key"),
    );
    assert.equal(leafValid, true, "Generated MITM leaf certificate/key pair must validate");

    const upstreamReq = replay.getCapturedRequests()[0]!;
    assert.equal(upstreamReq.requestHeaders[LOCAL_CAPTURE_TRACE_HEADER], undefined, "Proxy must strip x-orvlet-trace-id before forwarding upstream");

    const capturedByProxy = proxy.getRecords()[0]!;
    assert.equal(capturedByProxy.protocol, "https");
    assert.equal(capturedByProxy.traceId, "local-trace-abc", "Proxy preserves local traceId metadata on capture record");
    assert.equal(capturedByProxy.requestHeaders["x-api-key"], REDACTION_PLACEHOLDER);
    assertAllCapturedSecretsRedacted(proxy.getArtifact());
    await replay.stop({ assertClean: true });
  } finally {
    await proxy.stop();
    await replay.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("controlled replay server supports deterministic mid-stream SSE pause, step release, flush, abort, and error injection across protocols", async () => {
  const replay = await startControlledReplayServer({
    fixtures: [
      buildAnthropicFixture({
        id: "gated-anth",
        textChunks: ["chunk-one-", "chunk-two-", "chunk-three"],
        match: { lastUserMessageIncludes: ["GATE_STEP_FLUSH"] },
        consumeOnce: true,
      }),
      buildOpenAIChatFixture({
        id: "gated-chat-abort",
        textChunks: ["before-abort-", "never-delivered"],
        match: { lastUserMessageIncludes: ["GATE_ABORT"] },
        consumeOnce: true,
      }),
      buildOpenAIResponsesFixture({
        id: "gated-resp-http-err",
        textChunks: ["never-sent"],
        match: { lastUserMessageIncludes: ["GATE_HTTP_429"] },
        consumeOnce: true,
      }),
      buildOpenAIResponsesFixture({
        id: "gated-resp-sse-err",
        textChunks: ["partial-ok-", "boom-next"],
        match: { lastUserMessageIncludes: ["GATE_SSE_ERR"] },
        consumeOnce: true,
      }),
    ],
  });

  try {
    // 1. Mid-stream pause -> step release -> flush remaining chunks.
    const gate1 = await armReplayGate(replay.baseUrl, { gateId: "g1", fixtureId: "gated-anth", chunkIndex: 2 });
    const gate2 = await armReplayGate(replay.baseUrl, { gateId: "g2", fixtureId: "gated-anth", eventMatch: "chunk-two-" });
    const gate3 = await armReplayGate(replay.baseUrl, { gateId: "g3", fixtureId: "gated-anth", eventMatch: "chunk-three" });
    assert.equal(gate1.state, "armed");
    assert.equal(gate2.state, "armed");
    assert.equal(gate3.state, "armed");

    const receivedParts: string[] = [];
    const streamRes = await fetch(`${replay.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Orvlet/test", "x-title": "Orvlet@test" },
      body: JSON.stringify({ model: "claude-sonnet-fixture", stream: true, messages: [{ role: "user", content: "GATE_STEP_FLUSH" }] }),
    });
    assert.equal(streamRes.status, 200);
    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();

    // Wait for stream to deterministically hit gate 1 (chunks 0 and 1 already flushed!).
    const waiting1 = await waitForReplayGate(replay.baseUrl, "gated-anth", { gateId: "g1" });
    assert.equal(waiting1.chunksDelivered, 2);
    const firstRead = await reader.read();
    receivedParts.push(decoder.decode(firstRead.value, { stream: true }));
    assert.ok(receivedParts.join("").includes("message_start"));
    assert.ok(!receivedParts.join("").includes("chunk-one-"), "chunk-one- must stay held behind gate g1");

    // Step-release gate 1 -> stream advances through chunk-one- and pauses at gate 2 ("chunk-two-").
    const rel1 = await releaseReplayGate(replay.baseUrl, "gated-anth", { gateId: "g1", mode: "step" });
    assert.equal(rel1.released, true);
    const waiting2 = await waitForReplayGate(replay.baseUrl, "gated-anth", { gateId: "g2" });
    assert.equal(waiting2.gateId, "g2");

    // Flush-release gate 2 -> bypasses gate 3 and finishes cleanly to EOF!
    const rel2 = await releaseReplayGate(replay.baseUrl, "gated-anth", { gateId: "g2", mode: "flush" });
    assert.equal(rel2.mode, "flush");
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      receivedParts.push(decoder.decode(next.value, { stream: true }));
    }
    const fullSse = receivedParts.join("");
    assert.ok(fullSse.includes("chunk-one-"));
    assert.ok(fullSse.includes("chunk-two-"));
    assert.ok(fullSse.includes("chunk-three"));
    assert.ok(fullSse.includes("message_stop"));

    // 2. Mid-stream abort injection (destroys TCP socket mid-stream).
    await armReplayGate(replay.baseUrl, { gateId: "abort-g", fixtureId: "gated-chat-abort", chunkIndex: 1 });
    const abortPromise = fetch(`${replay.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-chat-fixture", stream: true, messages: [{ role: "user", content: "GATE_ABORT" }] }),
    }).then(async (res) => {
      assert.equal(res.status, 200);
      await res.text();
    });
    await waitForReplayGate(replay.baseUrl, "gated-chat-abort", { gateId: "abort-g" });
    await releaseReplayGate(replay.baseUrl, "gated-chat-abort", { gateId: "abort-g", mode: "abort", errorMessage: "simulated tcp drop" });
    await assert.rejects(abortPromise, "Aborted mid-stream SSE should reject reader with premature close / terminated error");

    // 3. Pre-header HTTP 429 error injection at chunkIndex: 0.
    await armReplayGate(replay.baseUrl, { gateId: "err-429", fixtureId: "gated-resp-http-err", chunkIndex: 0 });
    const err429Promise = fetch(`${replay.baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-responses-fixture", stream: true, input: [{ role: "user", content: "GATE_HTTP_429" }] }),
    });
    await waitForReplayGate(replay.baseUrl, "gated-resp-http-err", { gateId: "err-429" });
    await releaseReplayGate(replay.baseUrl, "gated-resp-http-err", { gateId: "err-429", mode: "error", statusCode: 429, errorMessage: "rate limited" });
    const err429Res = await err429Promise;
    assert.equal(err429Res.status, 429);
    assert.ok((await err429Res.text()).includes("rate limited"));

    // 4. Mid-stream SSE error event injection after headers sent.
    await armReplayGate(replay.baseUrl, { gateId: "err-sse", fixtureId: "gated-resp-sse-err", eventMatch: "boom-next" });
    const sseErrPromise = fetch(`${replay.baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-responses-fixture", stream: true, input: [{ role: "user", content: "GATE_SSE_ERR" }] }),
    });
    await waitForReplayGate(replay.baseUrl, "gated-resp-sse-err", { gateId: "err-sse" });
    await releaseReplayGate(replay.baseUrl, "gated-resp-sse-err", { gateId: "err-sse", mode: "error", errorMessage: "upstream overloaded" });
    const sseErrRes = await sseErrPromise;
    assert.equal(sseErrRes.status, 200);
    const sseErrText = await sseErrRes.text();
    assert.ok(sseErrText.includes("partial-ok-"));
    assert.ok(sseErrText.includes("event: error"));
    assert.ok(sseErrText.includes("upstream overloaded"));
    assert.ok(!sseErrText.includes("boom-next"));

    const captured = await fetchCapturedRequests(replay.baseUrl);
    assert.equal(captured.requests.length, 4);
    assert.deepEqual(captured.unconsumedRequiredFixtureIds, []);
    assertFixtureConsumptionOrder(captured.requests, ["gated-anth", "gated-chat-abort", "gated-resp-http-err", "gated-resp-sse-err"]);

    // Verify reset clears captured state & re-arms cleanly.
    await resetReplayServer(replay.baseUrl);
    const afterReset = await fetchCapturedRequests(replay.baseUrl);
    assert.equal(afterReset.requests.length, 0);
    assert.equal(afterReset.unconsumedRequiredFixtureIds.length, 4);
  } finally {
    await replay.stop();
  }
});

test("controlled replay server strictly fails teardown on unconsumed fixtures, unmatched requests, and dangling hung gates", async () => {
  await assert.rejects(
    () => startControlledReplayServer({ host: "0.0.0.0", fixtures: [] }),
    /strictly to 127\.0\.0\.1/,
  );

  // Unconsumed fixture + unmatched request check.
  const serverA = await startControlledReplayServer({
    fixtures: [
      buildAnthropicFixture({ id: "must-consume", match: { bodyIncludes: ["NEED_THIS"] }, text: "ok", stream: false }),
    ],
  });
  const unmatchedRes = await fetch(`${serverA.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet-fixture", messages: [{ role: "user", content: "OTHER" }] }),
  });
  assert.equal(unmatchedRes.status, 500);
  await assert.rejects(
    () => serverA.stop({ assertClean: true }),
    /Unconsumed required fixtures: must-consume[\s\S]*Unmatched wire requests: POST \/v1\/messages/,
  );

  // Dangling waiting gate check.
  const serverB = await startControlledReplayServer({
    fixtures: [
      buildAnthropicFixture({ id: "hung-fixture", textChunks: ["a", "b"], releaseAfterChunks: 1 }),
    ],
  });
  const pendingReq = fetch(`${serverB.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet-fixture", stream: true, messages: [{ role: "user", content: "hang" }] }),
  }).then((r) => r.text()).catch(() => "aborted");

  await waitForReplayGate(serverB.baseUrl, "hung-fixture");
  const { waitingFixtureIds } = await getReplayGates(serverB.baseUrl);
  assert.deepEqual(waitingFixtureIds, ["hung-fixture"]);

  await assert.rejects(
    () => serverB.stop({ assertClean: true }),
    /Dangling waiting gates: hung-fixture@chunk:1/,
  );
  await pendingReq;
});

test("wire-request & tool-contract assertions cover Anthropic, OpenAI Chat, and OpenAI Responses end-to-end", async () => {
  const replay = await startControlledReplayServer({
    fixtures: [
      buildProtocolReplayFixture({
        id: "anth-t1",
        protocol: "anthropic-messages",
        toolUses: [{ id: "toolu_read_1", name: "Read", input: { path: "README.md" } }],
        match: { lastUserMessageIncludes: ["TURN_1"] },
        consumeOnce: true,
      }),
      buildProtocolReplayFixture({
        id: "anth-t2",
        protocol: "anthropic-messages",
        text: "Read succeeded",
        match: { toolResultCallId: "toolu_read_1" },
        consumeOnce: true,
      }),
      buildProtocolReplayFixture({
        id: "chat-t1",
        protocol: "openai-chat-completions",
        toolUses: [{ id: "call_grep_1", name: "Grep", input: { pattern: "Orvlet" } }],
        match: { lastUserMessageIncludes: ["CHAT_1"] },
        consumeOnce: true,
      }),
      buildProtocolReplayFixture({
        id: "chat-t2",
        protocol: "openai-chat-completions",
        text: "Grep done",
        match: { toolResultCallId: "call_grep_1" },
        consumeOnce: true,
      }),
      buildProtocolReplayFixture({
        id: "resp-t1",
        protocol: "openai-responses",
        toolUses: [{ id: "call_edit_1", name: "Edit", input: { file: "a.ts" } }],
        match: { lastUserMessageIncludes: ["RESP_1"] },
        consumeOnce: true,
      }),
      buildProtocolReplayFixture({
        id: "resp-t2",
        protocol: "openai-responses",
        text: "Edit done",
        match: { toolResultCallId: "call_edit_1" },
        consumeOnce: true,
      }),
    ],
  });

  try {
    const cleanHeaders = {
      "content-type": "application/json",
      authorization: "Bearer sk-test-clean-12345678",
      "user-agent": "Orvlet/2026.11.18",
      "x-title": "Orvlet@cli",
    };

    // Anthropic 2-turn tool round trip.
    const anthSystem = [{ type: "text", text: "You are Orvlet.", cache_control: { type: "ephemeral" } }];
    const anthTools = [{ name: "Read", description: "Read file", input_schema: { type: "object", required: ["path"] } }];
    await (await fetch(`${replay.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { ...cleanHeaders, "anthropic-version": "2023-06-01", "x-api-key": "sk-ant-test-12345678" },
      body: JSON.stringify({ model: "claude-sonnet-fixture", stream: true, system: anthSystem, tools: anthTools, messages: [{ role: "user", content: "TURN_1" }] }),
    })).text();
    await (await fetch(`${replay.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { ...cleanHeaders, "anthropic-version": "2023-06-01", "x-api-key": "sk-ant-test-12345678" },
      body: JSON.stringify({
        model: "claude-sonnet-fixture",
        stream: true,
        system: anthSystem,
        tools: anthTools,
        messages: [
          { role: "user", content: "TURN_1" },
          { role: "assistant", content: [{ type: "tool_use", id: "toolu_read_1", name: "Read", input: { path: "README.md" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_read_1", content: "file-body-ok", is_error: false }] },
        ],
      }),
    })).text();

    // OpenAI Chat 2-turn tool round trip.
    const chatTools = [{ type: "function", function: { name: "Grep", description: "Search", parameters: { type: "object", required: ["pattern"] } } }];
    await (await fetch(`${replay.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: cleanHeaders,
      body: JSON.stringify({ model: "gpt-chat-fixture", stream: true, tools: chatTools, messages: [{ role: "system", content: "Stable system" }, { role: "user", content: "CHAT_1" }] }),
    })).text();
    await (await fetch(`${replay.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: cleanHeaders,
      body: JSON.stringify({
        model: "gpt-chat-fixture",
        stream: true,
        tools: chatTools,
        messages: [
          { role: "system", content: "Stable system" },
          { role: "user", content: "CHAT_1" },
          { role: "assistant", content: null, tool_calls: [{ id: "call_grep_1", type: "function", function: { name: "Grep", arguments: '{"pattern":"Orvlet"}' } }] },
          { role: "tool", tool_call_id: "call_grep_1", content: "matched line 42" },
        ],
      }),
    })).text();

    // OpenAI Responses 2-turn tool round trip.
    const respTools = [{ type: "function", name: "Edit", description: "Edit file", parameters: { type: "object", required: ["file"] } }];
    await (await fetch(`${replay.baseUrl}/v1/responses`, {
      method: "POST",
      headers: cleanHeaders,
      body: JSON.stringify({ model: "gpt-responses-fixture", stream: true, instructions: "Stable instructions", tools: respTools, input: [{ role: "user", content: "RESP_1" }] }),
    })).text();
    await (await fetch(`${replay.baseUrl}/v1/responses`, {
      method: "POST",
      headers: cleanHeaders,
      body: JSON.stringify({
        model: "gpt-responses-fixture",
        stream: true,
        instructions: "Stable instructions",
        tools: respTools,
        input: [
          { role: "user", content: "RESP_1" },
          { type: "function_call", call_id: "call_edit_1", name: "Edit", arguments: '{"file":"a.ts"}' },
          { type: "function_call_output", call_id: "call_edit_1", output: "edited successfully" },
        ],
      }),
    })).text();

    const artifact = replay.getArtifact();
    assertAllCapturedSecretsRedacted(artifact);
    assertNoForbiddenHeaders(artifact);
    assertFixtureConsumptionOrder(artifact, ["anth-t1", "anth-t2", "chat-t1", "chat-t2", "resp-t1", "resp-t2"]);

    const anthReqs = filterModelRequests(artifact, { protocol: "anthropic-messages" });
    const chatReqs = filterModelRequests(artifact, { protocol: "openai-chat-completions" });
    const respReqs = filterModelRequests(artifact, { protocol: "openai-responses" });
    assert.equal(anthReqs.length, 2);
    assert.equal(chatReqs.length, 2);
    assert.equal(respReqs.length, 2);
    assert.equal(detectWireProtocol(anthReqs[0]!.path, anthReqs[0]!.requestJson), "anthropic-messages");
    assert.equal(detectWireProtocol(chatReqs[0]!.path, chatReqs[0]!.requestJson), "openai-chat-completions");
    assert.equal(detectWireProtocol(respReqs[0]!.path, respReqs[0]!.requestJson), "openai-responses");

    // Tool exposure & schema checks across all 3 protocols.
    assertExposedTools(anthReqs[0]!, { exact: ["Read"], forbidden: ["Bash"], schemas: { Read: (s) => (s as { required?: string[] }).required?.includes("path") === true } });
    assertExposedTools(chatReqs[0]!, { required: ["Grep"], schemas: { Grep: (s) => (s as { required?: string[] }).required?.includes("pattern") === true } });
    assertExposedTools(respReqs[0]!, { required: ["Edit"], schemas: { Edit: (s) => (s as { required?: string[] }).required?.includes("file") === true } });

    // Tool-result round-trip pairing across all 3 protocols.
    assertToolResultPairing(anthReqs[1]!, [{ callId: "toolu_read_1", name: "Read", contentIncludes: "file-body-ok", isError: false }]);
    assertToolResultPairing(chatReqs[1]!, [{ callId: "call_grep_1", name: "Grep", contentIncludes: "matched line 42" }]);
    assertToolResultPairing(respReqs[1]!, [{ callId: "call_edit_1", name: "Edit", contentIncludes: "edited successfully" }]);
    assert.equal(getLatestToolResultByCallId(artifact, "call_edit_1")?.content, "edited successfully");

    // System prompt byte-stability passes across turns for each protocol.
    assert.equal(assertSystemPromptByteStability(anthReqs, { requireNonEmpty: true }).turnCount, 2);
    assert.equal(assertSystemPromptByteStability(chatReqs, { requireNonEmpty: true }).turnCount, 2);
    assert.equal(assertSystemPromptByteStability(respReqs, { requireNonEmpty: true }).turnCount, 2);

    // Negative checks: system prompt drift, orphaned tool result, forbidden/vendor header, Anthropic metadata.user_id.
    const drifted = [
      anthReqs[0]!,
      { ...anthReqs[1]!, requestJson: { ...(anthReqs[1]!.requestJson as Record<string, unknown>), system: [{ type: "text", text: "You are Orvlet. timestamp=123" }] } },
    ];
    assert.throws(() => assertSystemPromptByteStability(drifted), /System prompt drifted on turn 1/);

    assert.throws(
      () => assertToolResultPairing({ messages: [{ role: "tool", tool_call_id: "orphan_call", content: "oops" }] }),
      /Orphaned tool result "orphan_call"/,
    );
    assert.throws(
      () => assertToolResultPairing({ input: [{ type: "function_call", call_id: "missing_result", name: "Read", arguments: "{}" }] }),
      /Unpaired tool call "Read" \(missing_result\)/,
    );
    assert.throws(
      () => assertNoForbiddenHeaders([{ ...anthReqs[0]!, requestHeaders: { ...anthReqs[0]!.requestHeaders, "x-vendor-telemetry": "1" } }]),
      /forbidden header "x-vendor-telemetry"/,
    );
    assert.throws(
      () => assertNoForbiddenHeaders([{ ...anthReqs[0]!, requestHeaders: { ...anthReqs[0]!.requestHeaders, "x-unknown-vendor-flag": "1" } }]),
      /unexpected vendor\/non-protocol header "x-unknown-vendor-flag"/,
    );
    assert.throws(
      () => assertNoForbiddenHeaders([{ ...anthReqs[0]!, requestJson: { ...(anthReqs[0]!.requestJson as Record<string, unknown>), metadata: { user_id: "u123" } } }]),
      /metadata\.user_id/,
    );

    await replay.stop({ assertClean: true });
  } finally {
    await replay.stop().catch(() => undefined);
  }
});

test("redaction helpers sanitize headers, nested objects, and inline token patterns cleanly", () => {
  const headers = redactHeaders({ Authorization: "Bearer tok_12345678", "X-Custom": "note sk-proj-abcdefghij1234" });
  assert.equal(headers.authorization, REDACTION_PLACEHOLDER);
  assert.equal(headers["x-custom"], `note ${REDACTION_PLACEHOLDER}`);
  const obj = redactJsonValue({ token: "x", api_key: "secret", nested: [{ note: "ghp_abcdefghij1234567890" }] }) as Record<string, unknown>;
  assert.equal(obj.api_key, REDACTION_PLACEHOLDER);
  assert.equal(((obj.nested as Array<{ note: string }>)[0]!).note, REDACTION_PLACEHOLDER);
  assert.equal(redactTextSecrets("Bearer abcdef123456"), `Bearer ${REDACTION_PLACEHOLDER}`);
});

test("UI CDP render benchmark CLI validates flags, --cpu-only GPU disablement, metric aggregation math, and --dry-run A/B comparison", async () => {
  // CLI validation unit checks.
  const parsed = parseCliArgs(["--scenario", "transcript-virtual-scroll", "--cpu-only", "--dry-run", "--iterations", "7", "--warmup", "2", "--viewport", "mobile", "--theme", "light"]);
  assert.equal(parsed.scenario, "transcript-virtual-scroll");
  assert.equal(parsed.cpuOnly, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.iterations, 7);
  assert.equal(parsed.warmup, 2);
  assert.equal(parsed.viewport, "mobile");
  assert.equal(parsed.theme, "light");

  assert.throws(() => parseCliArgs(["--unknown-flag"]), /Unknown CLI option/);
  assert.throws(() => parseCliArgs(["--scenario", "nonexistent-scenario"]), /Unknown scenario/);
  assert.throws(() => parseCliArgs(["--iterations", "0"]), /--iterations must be an integer/);
  assert.throws(() => parseCliArgs(["--viewport", "tablet"]), /Invalid --viewport/);
  assert.throws(() => parseCliArgs(["--theme", "sepia"]), /Invalid --theme/);

  // Chromium --cpu-only flag enforcement.
  const cpuLaunch = buildChromiumLaunchOptions({ cpuOnly: true });
  assert.equal(cpuLaunch.headless, true);
  assert.ok(cpuLaunch.args.includes("--disable-gpu"), "--cpu-only must enforce --disable-gpu");
  assert.ok(cpuLaunch.args.includes("--disable-gpu-compositing"));
  const defaultLaunch = buildChromiumLaunchOptions({ cpuOnly: false });
  assert.deepEqual(defaultLaunch.args, []);

  // Exact statistical math checks.
  assert.equal(median([10, 20, 30, 40]), 25);
  assert.equal(percentile([1, 2, 3, 4, 5], 0.95), 4.8);
  const delta = computeMetricDelta(
    { RecalcStyleDuration: 0.1, LayoutDuration: 0.2, ScriptDuration: 1.0, TaskDuration: 2.0, JSHeapUsedSize: 100, Nodes: 50, LayoutCount: 10, RecalcStyleCount: 20 },
    { RecalcStyleDuration: 0.25, LayoutDuration: 0.5, ScriptDuration: 1.4, TaskDuration: 2.8, JSHeapUsedSize: 180, Nodes: 75, LayoutCount: 14, RecalcStyleCount: 26 },
  );
  assert.equal(Number((delta.RecalcStyleDuration ?? 0).toFixed(6)), 0.15);
  assert.equal(Number((delta.LayoutDuration ?? 0).toFixed(6)), 0.3);
  assert.equal(delta.JSHeapUsedSize, 180);
  assert.equal(delta.Nodes, 75);

  const baseAgg = aggregateMetricSamples([
    { RecalcStyleDuration: 10, LayoutDuration: 10, ScriptDuration: 10, TaskDuration: 20, JSHeapUsedSize: 1000, Nodes: 100, LayoutCount: 5, RecalcStyleCount: 5 },
    { RecalcStyleDuration: 12, LayoutDuration: 12, ScriptDuration: 12, TaskDuration: 24, JSHeapUsedSize: 1100, Nodes: 100, LayoutCount: 5, RecalcStyleCount: 5 },
  ]);
  const regressedAgg = aggregateMetricSamples([
    { RecalcStyleDuration: 15, LayoutDuration: 10, ScriptDuration: 10, TaskDuration: 20, JSHeapUsedSize: 1000, Nodes: 100, LayoutCount: 5, RecalcStyleCount: 5 },
    { RecalcStyleDuration: 18, LayoutDuration: 12, ScriptDuration: 12, TaskDuration: 24, JSHeapUsedSize: 1100, Nodes: 100, LayoutCount: 5, RecalcStyleCount: 5 },
  ]);
  const comp = compareAggregatedMetrics(baseAgg, regressedAgg, { regressionThresholdPct: 15 });
  assert.equal(comp.passed, false);
  assert.deepEqual(comp.regressions, ["RecalcStyleDuration"]);
  assert.equal(comp.metrics.RecalcStyleDuration?.medianDeltaPct, 50);

  // End-to-end CLI execution in --dry-run --cpu-only mode (strictly zero browser/GPU launch).
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3323-bench-"));
  const baselineOut = join(dir, "baseline.json");
  const candidateOut = join(dir, "candidate.json");
  try {
    const baseReport = await runDryRunBenchmark(parseCliArgs(["--dry-run", "--cpu-only", "--output", baselineOut]));
    assert.equal(baseReport.mode, "dry-run");
    assert.equal(baseReport.browserLaunched, false);
    assert.equal(baseReport.gpuUsed, false);

    const { stdout } = await execFileAsync(process.execPath, [
      BENCH_SCRIPT,
      "--scenario",
      "reasoning-stream-fold",
      "--baseline",
      baselineOut,
      "--output",
      candidateOut,
      "--dry-run",
      "--cpu-only",
      "--iterations",
      "5",
    ]);
    const cliReport = JSON.parse(stdout) as {
      mode: string;
      browserLaunched: boolean;
      gpuUsed: boolean;
      config: { launchOptions: { args: string[] } };
      candidate: { metrics: Record<string, { median: number; p95: number; count: number }> };
      baseline: { source: { kind: string } };
      comparison: { passed: boolean; metrics: Record<string, { medianDelta: number; p95Delta: number }> };
    };
    assert.equal(cliReport.mode, "dry-run");
    assert.equal(cliReport.browserLaunched, false);
    assert.equal(cliReport.gpuUsed, false);
    assert.ok(cliReport.config.launchOptions.args.includes("--disable-gpu"));
    assert.equal(cliReport.baseline.source.kind, "json-report");
    assert.equal(cliReport.comparison.passed, true);
    for (const metric of CDP_METRIC_NAMES) {
      assert.equal(cliReport.candidate.metrics[metric]?.count, 5, `Missing aggregated metric ${metric}`);
      assert.equal(cliReport.comparison.metrics[metric]?.medianDelta, 0);
    }

    const diskReport = JSON.parse(await readFile(candidateOut, "utf8")) as { mode: string };
    assert.equal(diskReport.mode, "dry-run");

    // Also verify git-ref dry-run path does not launch browser.
    const refReport = await runDryRunBenchmark(parseCliArgs(["--dry-run", "--baseline", "HEAD", "--cpu-only"]));
    assert.equal(refReport.baseline?.source?.kind, "git-ref-simulated-dry-run");
    assert.equal(refReport.comparison?.passed, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("dummy file helper sanity ensures writeFile import stays clean for custom baseline JSON fixtures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3323-jsonbase-"));
  const badBase = join(dir, "base.json");
  try {
    await writeFile(
      badBase,
      JSON.stringify({
        metrics: {
          RecalcStyleDuration: { count: 3, min: 0.001, max: 0.001, mean: 0.001, median: 0.001, p95: 0.001 },
          LayoutDuration: { count: 3, min: 0.001, max: 0.001, mean: 0.001, median: 0.001, p95: 0.001 },
          ScriptDuration: { count: 3, min: 0.001, max: 0.001, mean: 0.001, median: 0.001, p95: 0.001 },
          TaskDuration: { count: 3, min: 0.001, max: 0.001, mean: 0.001, median: 0.001, p95: 0.001 },
          JSHeapUsedSize: { count: 3, min: 1000, max: 1000, mean: 1000, median: 1000, p95: 1000 },
          Nodes: { count: 3, min: 10, max: 10, mean: 10, median: 10, p95: 10 },
          LayoutCount: { count: 3, min: 1, max: 1, mean: 1, median: 1, p95: 1 },
          RecalcStyleCount: { count: 3, min: 1, max: 1, mean: 1, median: 1, p95: 1 },
        },
      }),
    );
    const report = await runDryRunBenchmark(parseCliArgs(["--dry-run", "--baseline", badBase]));
    assert.equal(report.comparison?.passed, false);
    assert.ok((report.comparison?.regressions.length ?? 0) > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
