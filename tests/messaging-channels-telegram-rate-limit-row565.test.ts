// Row 565: a Telegram Bot API 429's retry_after applies to connection setup and long polling,
// not only outgoing chat messages. Exercise the real connector and supervisor without network I/O.
import assert from "node:assert/strict";
import test from "node:test";
import { ChannelSupervisor } from "../packages/desktop/src/main/messagingChannels/channelSupervisor.ts";
import { TelegramConnector } from "../packages/desktop/src/main/messagingChannels/telegramConnector.ts";
import { waitFor } from "./messaging-channels-fakes.ts";

const BOT_TOKEN = "123456789:AArow565LocalTransportOnly0123456789";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("Telegram connection retries honor retry_after for getMe and getUpdates", async () => {
  const requests: Array<{ method: string; at: number }> = [];
  let getMeCalls = 0;
  let updateCalls = 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = new URL(url).pathname.split("/").at(-1)!;
    requests.push({ method, at: Date.now() });

    if (method === "getMe") {
      getMeCalls += 1;
      if (getMeCalls === 1) {
        return json(429, { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 2 } });
      }
      return json(200, { ok: true, result: { id: 4242, username: "local_test_bot" } });
    }

    assert.equal(method, "getUpdates");
    updateCalls += 1;
    if (updateCalls === 1) {
      return json(429, { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 4 } });
    }
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
  };

  const supervisor = new ChannelSupervisor({
    connector: new TelegramConnector({ botToken: BOT_TOKEN, fetch: fetchImpl, pollTimeoutSeconds: 1 }),
    onMessage: () => {},
    onStatus: () => {},
    log: () => {},
  });
  supervisor.start();

  try {
    await waitFor(() => updateCalls >= 2, 12_000, "second Telegram poll after retry_after");
    const getMe = requests.filter((request) => request.method === "getMe");
    const getUpdates = requests.filter((request) => request.method === "getUpdates");
    assert.ok(getMe.length >= 3, "the supervisor reconnects after the initial getMe rate limit and poll rate limit");
    assert.ok(getUpdates.length >= 2);
    assert.ok(getMe[1]!.at - getMe[0]!.at >= 1_900, "getMe retry waits for Telegram's 2-second instruction");
    assert.ok(getUpdates[1]!.at - getUpdates[0]!.at >= 3_900, "getUpdates retry waits for Telegram's 4-second instruction");
  } finally {
    await supervisor.stop();
  }

  assert.equal(supervisor.currentStatus.connection, "off");
});

test("a Telegram retry_after above 60 seconds stops reconnect instead of shortening the wait", async () => {
  let updateCalls = 0;
  const fetchImpl: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = new URL(url).pathname.split("/").at(-1);
    if (method === "getMe") return json(200, { ok: true, result: { id: 4242, username: "local_test_bot" } });
    assert.equal(method, "getUpdates");
    updateCalls += 1;
    return json(429, { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 61 } });
  };

  const supervisor = new ChannelSupervisor({
    connector: new TelegramConnector({ botToken: BOT_TOKEN, fetch: fetchImpl, pollTimeoutSeconds: 1 }),
    onMessage: () => {},
    onStatus: () => {},
    log: () => {},
  });
  supervisor.start();

  try {
    await waitFor(() => supervisor.currentStatus.connection === "stopped", 1_500, "explicit stop for an oversized retry_after");
    assert.equal(updateCalls, 1, "the supervisor does not retry before Telegram's requested delay");
    assert.match(supervisor.currentStatus.lastError ?? "", /61 seconds before retrying/u);
  } finally {
    await supervisor.stop();
  }
});
