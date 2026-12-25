// `orvlet exec --fork <session id>` (specs/client-protocol-extensions.md, row 1926): the headless run
// happens in a new session that starts as a copy of a stored session. The source session keeps every
// message; the copy is made by the runtime's own guarded fork (the one `_orvlet/session/fork` uses),
// which also keeps the session's durable resource references.
import { randomUUID } from "node:crypto";
import { createDenyPermissionBroker } from "@orvlet/core";
import type { OrvletApp, OrvletAppOptions } from "@orvlet/bootstrap";

export async function forkStoredSessionForHeadless(input: {
  createApp: (options: OrvletAppOptions) => OrvletApp | Promise<OrvletApp>;
  env: NodeJS.ProcessEnv;
  /** Finds the stored session to copy (it also refreshes imported sessions, as `--resume` does). */
  resolveSource: () => Promise<OrvletAppOptions["sessionId"]>;
  workingDirectory: string;
  providerRegistry: OrvletAppOptions["providerRegistry"];
  configuredDefaultModelSelection?: OrvletAppOptions["configuredDefaultModelSelection"];
  version: string;
}): Promise<NonNullable<OrvletAppOptions["sessionId"]>> {
  const sourceSessionId = await input.resolveSource();
  if (!sourceSessionId) throw new Error("No session to fork was given.");
  const source = await input.createApp({
    env: input.env,
    providerRegistry: input.providerRegistry,
    ...(input.configuredDefaultModelSelection ? { configuredDefaultModelSelection: input.configuredDefaultModelSelection } : {}),
    // The source session only runs the fork; nothing can ask for or receive an approval here.
    permissionBroker: createDenyPermissionBroker(),
    resume: true,
    sessionId: sourceSessionId,
    runtimeConfig: { workingDirectory: input.workingDirectory, modelStreaming: "on" },
    version: input.version,
  });
  try {
    // Restores the stored session (its history and its model choice) the way a resumed run does, so
    // the copy keeps the model the source was using.
    await source.resume();
    const turns = (await source.runtime.listSessionTurns?.()) ?? [];
    const last = turns.at(-1);
    if (!last) throw new Error(`Session ${String(sourceSessionId)} has no conversation to fork (or it does not exist).`);
    const fork = source.runtime.forkSessionAtMessageGuarded;
    if (!fork) throw new Error("This build cannot fork a session.");
    const result = await fork.call(source.runtime, {
      throughTurn: last.turnId,
      expectDrop: { turnIds: [] },
      sourceCommandId: `exec-fork-${randomUUID()}`,
    });
    return result.forkedSessionId as NonNullable<OrvletAppOptions["sessionId"]>;
  } finally {
    await source.close?.();
  }
}
