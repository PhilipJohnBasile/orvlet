// Asks the client to approve a command a protocol client wants to run (specs/client-protocol-extensions.md,
// row 1801). It is the same permission prompt the agent's `Bash` tool raises, so the client sees one
// kind of approval and the session's permission rules, timeout and external-content limits apply.
import { randomUUID } from "node:crypto";
import { createToolCallId, createTraceId, type PermissionBrokerPort, type SessionId } from "@orvlet/contracts";
import type { AcpSession } from "../session.js";

export async function requestCommandApproval(
  broker: PermissionBrokerPort | undefined,
  session: AcpSession,
  input: { argv: readonly string[]; cwd: string },
): Promise<{ approved: boolean; finish(success: boolean): void }> {
  const toolCallId = createToolCallId(randomUUID());
  const command = input.argv.map(shellQuote).join(" ");
  const finish = (success: boolean) => {
    session.send({ sessionUpdate: "tool_call_update", toolCallId: String(toolCallId), status: success ? "completed" : "failed" });
  };
  if (!broker) return { approved: false, finish };
  const result = await broker.requestPermission({
    requestId: randomUUID(),
    sessionId: session.id as SessionId,
    traceId: createTraceId(),
    toolCallId,
    toolName: "Bash",
    input: { command, cwd: input.cwd, description: "Command requested by a protocol client" },
    mode: session.currentModeId() as never,
    ruleId: "protocol.command",
    reason: "A client of the protocol asked to run this command in the sandbox.",
    riskLevel: "medium",
    requestedAt: new Date(),
  });
  return { approved: result.decision === "allow", finish };
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/u.test(value) ? value : `'${value.replace(/'/gu, `'\\''`)}'`;
}
