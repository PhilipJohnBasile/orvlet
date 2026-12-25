// Approval answers for non-interactive runs (specs/headless-server.md): `deny` picks the runtime's
// deny option; `ask` asks on the terminal. There is no approve-all policy.
import { createInterface } from "node:readline/promises";
import type { AcpPermissionAnswer, AcpPermissionRequest } from "./acp-session.js";

export type ApprovalPolicy = "deny" | "ask";

export function denyAnswer(request: AcpPermissionRequest): AcpPermissionAnswer {
  const deny = request.options.find((option) => option.kind === "reject_once" || option.kind === "reject_always");
  return deny ? { optionId: deny.optionId } : "cancelled";
}

export function describeApproval(request: AcpPermissionRequest): string {
  const lines = [`Approval needed: ${request.title}`];
  request.options.forEach((option, index) => lines.push(`  ${index + 1}. ${option.name}`));
  return lines.join("\n");
}

/** Asks on the terminal; anything but a listed number is a deny. */
export async function askOnTerminal(
  request: AcpPermissionRequest,
  io: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream },
  signal: AbortSignal,
): Promise<AcpPermissionAnswer> {
  const prompt = createInterface({ input: io.input, output: io.output, terminal: false });
  try {
    io.output.write(`${describeApproval(request)}\n`);
    const answer = await prompt.question("Choose a number (anything else denies): ", { signal });
    const choice = request.options[Number(answer.trim()) - 1];
    return choice ? { optionId: choice.optionId } : denyAnswer(request);
  } catch {
    return "cancelled";
  } finally {
    prompt.close();
  }
}
