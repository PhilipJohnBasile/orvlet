// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/offline-model-refusal.test.ts
// specs/offline-mode.md "Model requests of the agent" and specs/provider-neutral-models.md "Model
// fallback": a model request that Work offline refused is a network failure that is neither retried
// nor a fallback trigger, and it carries the offline message. The error is built exactly as the AI
// SDK builds it for a failed fetch (APICallError, isRetryable: true, the guard's EOFFLINE error as
// its cause), as observed with the real guard and the AI SDK's generateText. Without this rule that
// error was classified as a retryable server error (retryable within the default budget and a
// fallback trigger). The streaming turn path end to end is in
// apps/orvlet-cli/packages/bootstrap/test/offline-model-fallback.test.ts.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError, RetryError, generateText } from "ai";
import { isModelFallbackEligibleFailure } from "@orvlet/contracts";
import { installOfflineGuardForProcess } from "@orvlet/shared/offline-guard";
import { OFFLINE_ERROR_CODE, OFFLINE_ERROR_MESSAGE, parseNetworkAuditLines } from "@orvlet/shared/offline-mode";
import { classifyModelFailure, isRetryableFailure } from "../src/model/failure-classifier.ts";

function offlineRefusal(): Error {
  return Object.assign(new Error(OFFLINE_ERROR_MESSAGE), { code: OFFLINE_ERROR_CODE });
}

function refusedFetch(): APICallError {
  const fetchFailed = new TypeError("fetch failed", { cause: offlineRefusal() });
  return new APICallError({
    message: `Cannot connect to API: ${OFFLINE_ERROR_MESSAGE}`,
    cause: fetchFailed.cause,
    url: "http://192.0.2.1:8080/v1/chat/completions",
    requestBodyValues: {},
    isRetryable: true,
  });
}

test("a refused model request is a network failure that is not retried and never falls back", () => {
  for (const error of [
    refusedFetch(),
    new TypeError("fetch failed", { cause: offlineRefusal() }),
    new RetryError({ message: "Failed after 1 attempt", reason: "maxRetriesExceeded", errors: [refusedFetch()] }),
  ]) {
    const failure = classifyModelFailure(error);
    assert.equal(failure.reason, "network_error");
    assert.equal(failure.retryable, false, "the AI SDK's isRetryable does not make a refusal retryable");
    assert.equal(isRetryableFailure(failure), false);
    assert.equal(failure.message, OFFLINE_ERROR_MESSAGE);
    assert.equal(isModelFallbackEligibleFailure(failure), false, "a refusal never triggers a model fallback");
  }
});

test("other failures keep their classification", () => {
  const refused = new APICallError({
    message: "Cannot connect to API: connect ECONNREFUSED 127.0.0.1:1",
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" }),
    url: "http://127.0.0.1:1/v1/chat/completions",
    requestBodyValues: {},
    isRetryable: true,
  });
  const failure = classifyModelFailure(refused);
  assert.equal(failure.reason, "network_error");
  assert.equal(failure.retryable, true, "a local server that is down is still retried");

  const controller = new AbortController();
  controller.abort();
  assert.equal(classifyModelFailure(refusedFetch(), controller.signal).reason, "cancelled", "a cancellation stays a cancellation");
});

test("the real refusal of the guard and the AI SDK is classified the same way", { skip: process.platform === "win32" && "the guard targets macOS and Linux" }, async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-offline-refusal-"));
  const previousHome = process.env.ORVLET_DESKTOP_HOME_DIR;
  try {
    await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
    await writeFile(join(home, ".orvlet", "v2", "setting.json"), JSON.stringify({ offlineMode: true }));
    process.env.ORVLET_DESKTOP_HOME_DIR = home;
    const state = await installOfflineGuardForProcess("agent");
    assert.equal(state.isOffline(), true);
    let attempts = 0;
    const guarded = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function counted(this: net.Socket, ...args: unknown[]) {
      attempts += 1;
      return (guarded as (...rest: unknown[]) => net.Socket).apply(this, args);
    } as typeof net.Socket.prototype.connect;
    // RFC 5737 documentation address: the guard refuses it before any packet is sent.
    const provider = createOpenAICompatible({ name: "outside", baseURL: "http://192.0.2.1:8080/v1" });
    const error = await generateText({ model: provider("outside-model"), prompt: "hello", maxRetries: 0 }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    net.Socket.prototype.connect = guarded;
    assert.ok(error, "the request was refused");
    assert.equal(attempts, 1);
    const failure = classifyModelFailure(error);
    assert.equal(failure.reason, "network_error");
    assert.equal(failure.retryable, false);
    assert.equal(failure.message, OFFLINE_ERROR_MESSAGE);
    assert.equal(isModelFallbackEligibleFailure(failure), false);
    await new Promise((done) => setTimeout(done, 300));
    const audit = parseNetworkAuditLines(await readFile(join(home, ".orvlet", "v2", "network-audit.jsonl"), "utf8"));
    assert.ok(audit.some((entry) => entry.host === "192.0.2.1" && entry.decision === "blocked"));
  } finally {
    if (previousHome === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});
