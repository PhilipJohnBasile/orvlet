// `orvlet voice serve` and `orvlet voice remote-connect` (specs/cli-voice.md, "Remote dictation with
// this Mac's microphone"). Nothing listens unless the user runs `serve`; it ends on Ctrl-C or, with
// --ssh, when the remote session ends.
import { spawn, type ChildProcess } from "node:child_process";
import type { LightCommandContext } from "../light-commands.js";
import { createCliVoice } from "./cli-voice.js";
import { removeRemoteMicConnection, writeRemoteMicConnection } from "./cli-voice-remote-client.js";
import { REMOTE_MIC_DEFAULT_PORT, startRemoteMicServer } from "./cli-voice-remote-server.js";

const USAGE = [
  "Usage:",
  "  orvlet voice serve [--port <n>] [--ssh <destination> [--remote-port <n>] [-- <remote orvlet arguments>]]",
  "  orvlet voice remote-connect --port <n>   (reads the token from stdin)",
  "  orvlet voice remote-connect --off",
].join("\n");

const REMOTE_FILE = "~/.orvlet/cli/remote-mic.json";

/**
 * The SSH argument vectors `serve --ssh` runs (exported for tests). The token is never in argv.
 * `ExitOnForwardFailure` ends the session when the remote port cannot be forwarded, so the remote
 * CLI never sends the token to another listener on that port.
 */
export function remoteMicSshCommands(destination: string, port: number, remoteArgs: readonly string[], remotePort = port) {
  return {
    writeFile: ["ssh", destination, `umask 077 && mkdir -p ~/.orvlet/cli && cat > ${REMOTE_FILE}`],
    session: [
      "ssh",
      "-o",
      "ExitOnForwardFailure=yes",
      "-t",
      "-R",
      `127.0.0.1:${remotePort}:127.0.0.1:${port}`,
      destination,
      "orvlet",
      ...remoteArgs,
    ],
    removeFile: ["ssh", destination, `rm -f ${REMOTE_FILE}`],
  };
}

function parsePort(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : Number.NaN;
}

type Spawn = (command: string, args: readonly string[], options: Parameters<typeof spawn>[2]) => ChildProcess;

function run(spawnProcess: Spawn, argv: readonly string[], stdinText: string | undefined, inherit: boolean): Promise<number> {
  return new Promise((resolve) => {
    const child = spawnProcess(argv[0]!, argv.slice(1), {
      stdio: inherit ? "inherit" : [stdinText === undefined ? "ignore" : "pipe", "ignore", "inherit"],
    });
    if (stdinText !== undefined && child.stdin) child.stdin.end(stdinText);
    child.on("error", () => resolve(127));
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function readAllStdin(stdin: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

export async function runVoiceCommand(
  context: LightCommandContext & { spawnProcess?: Spawn },
): Promise<number> {
  const [sub, ...rest] = context.argv;
  const separator = rest.indexOf("--");
  const flags = separator >= 0 ? rest.slice(0, separator) : rest;
  const remoteArgs = separator >= 0 ? rest.slice(separator + 1) : [];
  const flag = (name: string) => {
    const index = flags.indexOf(name);
    return index >= 0 ? flags[index + 1] : undefined;
  };
  const write = (text: string) => context.stdout.write(`${text}\n`);
  const fail = (text: string) => {
    context.stderr.write(`${text}\n`);
    return 1;
  };
  if (sub === "remote-connect") {
    if (flags.includes("--off")) {
      await removeRemoteMicConnection(context.env);
      write("Remote dictation connection removed.");
      return 0;
    }
    const port = parsePort(flag("--port"));
    if (!port || Number.isNaN(port)) return fail(USAGE);
    const token = (await readAllStdin(context.stdin)).trim();
    if (!/^[A-Za-z0-9_-]{16,128}$/u.test(token)) return fail("Paste the token `orvlet voice serve` printed on your Mac.");
    await writeRemoteMicConnection(context.env, { version: 1, port, token });
    write(`/voice in the Orvlet CLI on this host now dictates through 127.0.0.1:${port} (your Mac's microphone).`);
    return 0;
  }
  if (sub !== "serve") return fail(USAGE);
  const port = parsePort(flag("--port")) ?? REMOTE_MIC_DEFAULT_PORT;
  if (Number.isNaN(port)) return fail(USAGE);
  const destination = flag("--ssh");
  if (flags.includes("--ssh") && !destination) return fail(USAGE);
  // A destination is never an ssh option (`-oProxyCommand=…` would run a command).
  if (destination?.startsWith("-")) return fail("The --ssh destination cannot start with '-'.");
  const remotePort = parsePort(flag("--remote-port"));
  if (flags.includes("--remote-port") && (!destination || !remotePort || Number.isNaN(remotePort))) return fail(USAGE);
  const voice = createCliVoice({ env: context.env });
  let server;
  try {
    server = await startRemoteMicServer({ voice, port });
  } catch (error) {
    await voice.dispose();
    return fail(`Could not listen on 127.0.0.1:${port}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const stopped = new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    context.stopSignal?.addEventListener("abort", stop, { once: true });
  });
  try {
    write(`Remote dictation is listening on 127.0.0.1:${server.port} until you press Ctrl-C.`);
    write("Audio stays on this Mac; only the transcript text is sent to the remote CLI.");
    if (!destination) {
      write(`Token (paste it into \`orvlet voice remote-connect --port ${server.port}\` on the remote host): ${server.token}`);
      write(`Forward the port yourself: ssh -R 127.0.0.1:${server.port}:127.0.0.1:${server.port} <host>`);
      await stopped;
      return 0;
    }
    const spawnProcess: Spawn = context.spawnProcess ?? ((command, args, options) => spawn(command, [...args], options));
    const tunnelPort = remotePort ?? server.port;
    const commands = remoteMicSshCommands(destination, server.port, remoteArgs, tunnelPort);
    const json = `${JSON.stringify({ version: 1, port: tunnelPort, token: server.token })}\n`;
    if ((await run(spawnProcess, commands.writeFile, json, false)) !== 0) {
      return fail(`Could not write ${REMOTE_FILE} on ${destination} over SSH.`);
    }
    const code = await Promise.race([run(spawnProcess, commands.session, undefined, true), stopped.then(() => 130)]);
    await run(spawnProcess, commands.removeFile, undefined, false);
    write("The remote session ended; remote dictation stopped.");
    return code;
  } finally {
    await server.close();
    await voice.dispose();
  }
}
