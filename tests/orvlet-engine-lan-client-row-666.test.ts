// The user-selected client path for an Orvlet Engine LAN share:
// specs/orvlet-engine-lan-sharing.md and specs/provider-neutral-models.md.
// This uses a real local HTTP socket and the production model-discovery client; the response
// server is a deterministic protocol fixture, not a real Engine or second device.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { orvletEngineLanBaseUrl } from "../packages/shared/src/orvlet-engine-lan.ts";
import { discoverProviderModels } from "../packages/services/src/model-provider/providerModelDiscovery.ts";

const LAN_KEY = `orvlet-lan-${"a".repeat(64)}`;
const MODEL_ID = "loaded-engine-model";

function reply(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function withShareProtocolFixture(
  run: (baseUrl: string, requests: string[]) => Promise<void>,
) {
  const requests: string[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    request.resume();
    requests.push(
      `${request.method} ${request.url} ${request.headers.authorization ?? "<no authorization>"}`,
    );
    if (request.headers.authorization !== `Bearer ${LAN_KEY}`) {
      reply(response, 401, { error: "A valid LAN key is required." });
      return;
    }
    if (request.method === "GET" && request.url === "/v1/models") {
      reply(response, 200, {
        object: "list",
        data: [{ id: MODEL_ID, object: "model", owned_by: "orvlet-engine" }],
      });
      return;
    }
    reply(response, 404, { error: "not found" });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  const baseUrl = orvletEngineLanBaseUrl({
    enabled: true,
    address: "127.0.0.1",
    port: address.port,
    scheme: "http",
    advertised: [],
    clients: [],
  });
  assert.ok(baseUrl);
  try {
    await run(baseUrl, requests);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("a share URL discovers its loaded model through the OpenAI-compatible client path", async () => {
  await withShareProtocolFixture(async (baseUrl, requests) => {
    const discovery = await discoverProviderModels({
      apiType: "openai-chat-completions",
      baseUrl,
      apiKey: LAN_KEY,
    });
    assert.deepEqual(
      discovery.models.map((model) => model.modelId),
      [MODEL_ID],
    );
    assert.ok(requests.includes(`GET /v1/models Bearer ${LAN_KEY}`));
    assert.ok(requests.every((request) => !request.includes("<no authorization>")));
  });
});
