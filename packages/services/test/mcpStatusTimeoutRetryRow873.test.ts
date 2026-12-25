// Run with: pnpm exec tsx --test packages/services/test/mcpStatusTimeoutRetryRow873.test.ts
// specs/prompt-suggestions.md "From connected apps": an ambient status read (composer suggestions)
// reports a timed-out `mcp/list` as is; it never re-asks a newly started status process. Settings'
// reads keep the one recovery retry.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { Emitter } from "@orvlet/rpc";
import type { OrvletProtocolMessage } from "@orvlet/shared";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { OrvletAgentProcessManager } from "../src/orvlet-agent/orvletAgentProcessManager.js";
import { OrvletProtocolClient } from "../src/orvlet-agent/orvletProtocolClient.js";
import type { OrvletProtocolTransport, OrvletProtocolTransportClosedEvent } from "../src/orvlet-agent/orvletProtocolTransport.js";

function memoryClient() {
  const incoming = new Emitter<OrvletProtocolMessage>();
  const closed = new Emitter<OrvletProtocolTransportClosedEvent>();
  const transport: OrvletProtocolTransport = {
    kind: "memory",
    onMessage: incoming.event,
    onClose: closed.event,
    async send() {},
    dispose() {
      incoming.dispose();
      closed.dispose();
    },
  };
  return new OrvletProtocolClient(transport);
}

async function countMcpListAttempts(timeoutRetry: boolean | undefined): Promise<{ attempts: number; error: unknown }> {
  const client = memoryClient();
  const getClient = mock.method(OrvletAgentProcessManager.prototype, "getClient", async () => client);
  let attempts = 0;
  const request = mock.method(OrvletProtocolClient.prototype, "request", async (method: string) => {
    if (method === "mcp/list") {
      attempts += 1;
      throw new Error(`Orvlet Protocol request timed out: ${method}`);
    }
    return {};
  });
  const service = createOrvletAgentService({});
  try {
    await service.listMcpServerStatuses({
      workspacePath: "/private/row873",
      mode: "status",
      ...(timeoutRetry === undefined ? {} : { timeoutRetry }),
    });
    return { attempts, error: undefined };
  } catch (error) {
    return { attempts, error };
  } finally {
    getClient.mock.restore();
    request.mock.restore();
    client.dispose();
    await service.disposeAllAndWait();
  }
}

test("an ambient status read reports a timeout without re-asking", async () => {
  const ambient = await countMcpListAttempts(false);
  assert.equal(ambient.attempts, 1);
  assert.match(String(ambient.error), /timed out: mcp\/list/u);
});

test("Settings' default read keeps its one recovery retry", async () => {
  const settings = await countMcpListAttempts(undefined);
  assert.equal(settings.attempts, 2);
});
