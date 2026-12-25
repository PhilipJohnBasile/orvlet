// SPDX-License-Identifier: Apache-2.0
// Strict read-only terminal-host admission probe (specs/persistent-terminals.md).
import { lstat } from "node:fs/promises";
import { z } from "zod";
import { TerminalHostIncompatibleError } from "./terminalHostHandshake.js";
import { terminalHostPaths, type TerminalHostSessionInfo } from "./terminalHostProtocol.js";

const admissionSessionsSchema = z.object({
  t: z.literal("sessions"),
  rid: z.number().int(),
  sessions: z.array(z.object({
    id: z.string().min(1), workspaceKey: z.string(), cwd: z.string(), shell: z.string(),
    createdAt: z.number().finite(), attached: z.boolean(),
    exited: z.object({ code: z.number().int() }).strict().nullable(),
    label: z.string().optional(), agentId: z.string().optional(), pid: z.number().int().positive().optional(),
    handoff: z.object({ taskId: z.string(), handoffId: z.string() }).strict().optional(),
  }).strict()),
}).strict();

/** A protocol reply must prove terminal absence before checkout admission. */
export function terminalSessionsForAdmission(reply: unknown): TerminalHostSessionInfo[] {
  const result = admissionSessionsSchema.safeParse(reply);
  if (!result.success) throw new Error("Terminal-host activity could not be established from its reply.");
  return result.data.sessions;
}

/** Strict read-only admission: unknown token/socket/pipe/handshake errors never mean absence. */
export async function probeTerminalHostForAdmissionWithConnector<TClient>(
  dir: string,
  connect: (targetDir: string) => Promise<TClient>,
): Promise<
  | { kind: "connected"; client: TClient }
  | { kind: "incompatible"; error: TerminalHostIncompatibleError }
  | { kind: "none" }
> {
  const paths = terminalHostPaths(dir);
  const info = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return { kind: "none" };
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error("Terminal-host activity directory cannot be inspected safely.");
  }
  const present = await Promise.all(
    [paths.socket, paths.pipe, paths.pid, paths.token].map((path) =>
      lstat(path).then(() => true).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      }),
    ),
  );
  if (present.every((value) => !value)) return { kind: "none" };
  try {
    return { kind: "connected", client: await connect(dir) };
  } catch (error) {
    if (error instanceof TerminalHostIncompatibleError) return { kind: "incompatible", error };
    throw error;
  }
}
