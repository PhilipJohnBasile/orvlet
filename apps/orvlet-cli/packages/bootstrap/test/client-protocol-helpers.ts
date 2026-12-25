// Shared setup of the client-protocol tests (specs/client-protocol-extensions.md): an in-process
// `orvlet acp` over in-memory streams against the real runtime with a scripted model.
import assert from "node:assert/strict";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { FakeAcpClient, type AcpHome } from "./acp-harness.ts";

export interface TestAgent {
  client: FakeAcpClient;
  init: Record<string, unknown>;
  stop(): Promise<void>;
}

export async function startAgent(
  home: AcpHome,
  options: { orvlet?: Record<string, unknown>; expectInitializeError?: boolean; version?: string } = {},
): Promise<TestAgent> {
  const client = new FakeAcpClient();
  const server = runOrvletAcpAgent({
    env: { ...home.env },
    input: client.input,
    output: client.output,
    stderr: { write: () => true } as never,
    version: options.version ?? "test",
  });
  const init = await client.call("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
    ...(options.orvlet ? { _meta: { orvlet: options.orvlet } } : {}),
  });
  if (!options.expectInitializeError) assert.equal(init.error, undefined, JSON.stringify(init.error));
  return {
    client,
    init: (init.result ?? init) as Record<string, unknown>,
    stop: async () => {
      client.input.end();
      await server;
    },
  };
}

export const code = (response: { error?: unknown }) => (response.error as { code: number } | undefined)?.code;
export const errorData = (response: { error?: unknown }) => (response.error as { data?: Record<string, unknown> } | undefined)?.data;

export async function newSession(agent: TestAgent, cwd: string, meta?: Record<string, unknown>): Promise<string> {
  const created = await agent.client.call("session/new", { cwd, mcpServers: [], ...(meta ? { _meta: meta } : {}) });
  assert.equal(created.error, undefined, JSON.stringify(created.error));
  return (created.result as { sessionId: string }).sessionId;
}
