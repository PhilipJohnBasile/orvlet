// The agent keeper as a program: `orvlet external-agent __keeper` (specs/external-agents.md, "Keep
// external agents running after quit"). The starter writes the configuration as the first stdin
// line; the keeper answers `{"type":"listening", socketPath, agentPid}` on stdout and afterwards
// writes nothing to stdout or stderr, so the starter may close both pipes and exit.
import { basename } from "node:path";
import { z } from "zod";
import { AGENT_KEEPER_PROCESS_TITLE } from "./record.js";
import { startAgentKeeper } from "./keeper.js";

const configSchema = z
  .object({
    folder: z.string().min(1).max(4096),
    command: z.string().min(1).max(4096),
    args: z.array(z.string().max(16_384)).max(256),
    cwd: z.string().min(1).max(4096),
    env: z.record(z.string(), z.string()),
    token: z.string().regex(/^[0-9a-f]{64}$/u),
    agentId: z.string().min(1).max(200),
    idleMinutes: z.number().int().min(1).max(24 * 60),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
    idleMs: z.number().int().min(10).max(24 * 60 * 60_000).optional(),
  })
  .strict();

function readFirstStdinLine(): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        process.stdin.off("data", onData);
        process.stdin.pause();
        resolve(buffer.slice(0, newline));
      } else if (buffer.length > 1024 * 1024) {
        reject(new Error("configuration too large"));
      }
    };
    process.stdin.on("data", onData);
    process.stdin.once("end", () => reject(new Error("no configuration")));
  });
}

function quietly(write: () => void) {
  try {
    write();
  } catch {
    // The starter may have closed the pipe already.
  }
}

export async function runAgentKeeperProgram(): Promise<number> {
  process.title = AGENT_KEEPER_PROCESS_TITLE;
  let config;
  try {
    config = configSchema.parse(JSON.parse(await readFirstStdinLine()));
  } catch {
    quietly(() => process.stdout.write(`${JSON.stringify({ type: "error", message: "Invalid keeper configuration." })}\n`));
    return 2;
  }
  // The title carries this keeper's folder key, so an orphan check can tell which keeper a PID is.
  process.title = `${AGENT_KEEPER_PROCESS_TITLE} ${basename(config.folder)}`;
  try {
    const handle = await startAgentKeeper(config);
    process.once("SIGTERM", () => void handle.shutdown());
    process.once("SIGINT", () => void handle.shutdown());
    quietly(() =>
      process.stdout.write(`${JSON.stringify({ type: "listening", socketPath: handle.socketPath, agentPid: handle.agentPid })}\n`),
    );
    quietly(() => process.stdout.end());
    return await handle.done;
  } catch (error) {
    quietly(() =>
      process.stdout.write(
        `${JSON.stringify({ type: "error", message: error instanceof Error ? error.message : String(error) })}\n`,
      ),
    );
    return 1;
  }
}
