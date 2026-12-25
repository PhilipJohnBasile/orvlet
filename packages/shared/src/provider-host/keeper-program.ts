// The provider host keeper as a program (specs/persistent-provider-hosts.md): Main's
// `out/main/providerHostKeeper.js` and the CLI's `orvlet engine __keeper` both run this.
import { runProviderHostKeeper, type ProviderHostKeeperConfig } from "./keeper.js";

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
      } else if (buffer.length > 64 * 1024) {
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

/**
 * The keeper as a program (Main's `out/main/providerHostKeeper.js` and the CLI's
 * `orvlet engine __keeper`): the starter writes the configuration as the first stdin line (tokens
 * never appear in argv or the environment); the keeper answers `{"type":"listening"}` on stdout and
 * from then on writes nothing to stdout or stderr, so the starter may close both pipes and exit.
 * Resolves with the exit code once the keeper has ended its engine.
 */
export async function runProviderHostKeeperProgram(): Promise<number> {
  process.title = "Orvlet provider host";
  // Detached from its starter: a closed terminal or pipe must not end the keeper.
  process.on("SIGHUP", () => undefined);
  process.stdout.on("error", () => undefined);
  process.stderr.on("error", () => undefined);
  try {
    const config = JSON.parse(await readFirstStdinLine()) as ProviderHostKeeperConfig;
    const keeper = await runProviderHostKeeper(config);
    process.on("SIGTERM", () => void keeper.shutdown("SIGTERM"));
    process.on("SIGINT", () => void keeper.shutdown("SIGINT"));
    quietly(() => process.stdout.write(`${JSON.stringify({ type: "listening", socketPath: keeper.socketPath })}\n`));
    await keeper.finished;
    return 0;
  } catch (error: unknown) {
    quietly(() =>
      process.stdout.write(`${JSON.stringify({ type: "failed", message: error instanceof Error ? error.message : String(error) })}\n`),
    );
    return 1;
  }
}
