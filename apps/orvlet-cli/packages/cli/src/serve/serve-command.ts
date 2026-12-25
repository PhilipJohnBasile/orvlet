// `orvlet serve` and `orvlet serve devices …` (specs/headless-server.md). The server process owns
// its runs, sidecars and routines; it listens on loopback only and removes its runtime files on exit.
import { realpath, rm, stat } from "node:fs/promises";
import type { Server } from "node:http";
import type { Server as NetServer } from "node:net";
import { join, resolve } from "node:path";
import { ACCESS_USAGE, runDeviceLinkCommand, runGroupsCommand, runUsersCommand } from "./access-command.js";
import { ServeAccessControl } from "./access-policy.js";
import { AccessStore, readAccessSnapshot } from "./access-store.js";

/** device id → user name without creating the database. */
async function deviceUserNamesReadOnly(path: string): Promise<Map<string, string>> {
  const snapshot = await readAccessSnapshot(path).catch(() => undefined);
  const names = new Map<string, string>();
  for (const [deviceId, userId] of snapshot?.deviceUsers ?? []) {
    const user = snapshot?.users.get(userId);
    if (user) names.set(deviceId, user.name);
  }
  return names;
}
import { ServeApi } from "./api.js";
import { ServeAuthenticator } from "./auth.js";
import { readServeConfig, serveStateDir } from "./config-files.js";
import { DevicesStore, SERVE_ROLES, type ServeRole } from "./devices-store.js";
import { DotResearchSchedule } from "./dot-research-schedule.js";
import { ensurePrivateDir, writeJsonFileAtomic } from "./file-io.js";
import { createServeHttpServer } from "./http-server.js";
import { RoutineScheduler } from "./routines.js";
import { createServeRpcServer } from "./rpc-socket.js";
import { claimSocketPath, defaultSocketPath, listenPrivateSocket } from "./socket-path.js";
import { ServeRunManager } from "./run-manager.js";
import { SidecarSupervisor } from "./sidecars.js";
import { ServerWorkflowEngine, ServerWorkflowStore } from "@orvlet/services/server-workflows";
import { ServeVideoJobs } from "../video-jobs/video-jobs.js";
import { defaultRoutesFile } from "../video-store.js";

export interface ServeCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: () => string;
  version: string;
  stopSignal?: AbortSignal;
}

export const SERVE_USAGE = `Usage: orvlet serve [--port <n>] [--host 127.0.0.1|::1] [--workspace <dir>]... [--socket <path> | --no-socket] [--max-runs <n>]
       orvlet serve devices list | add --name <name> --role view|start|admin | revoke <id|name> | rotate-key
${ACCESS_USAGE}

Runs the agent without the desktop app behind an authenticated local API, a web dashboard at
http://127.0.0.1:<port>/ and a Unix-socket JSON-RPC API. Loopback only; use an SSH tunnel to reach it
from another machine. Users, groups and permissions: specs/serve-access-control.md. See
specs/headless-server.md.
`;

const DEFAULT_PORT = 4747;
const LOOPBACK = new Map([
  ["127.0.0.1", "127.0.0.1"],
  ["localhost", "127.0.0.1"],
  ["::1", "::1"],
]);

interface ServeOptions {
  port: number;
  host: string;
  workspaces: string[];
  socket: string | null | undefined;
  maxRuns: number;
}

function parseServeOptions(argv: readonly string[], cwd: string): ServeOptions {
  const options: ServeOptions = { port: DEFAULT_PORT, host: "127.0.0.1", workspaces: [], socket: undefined, maxRuns: 4 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${arg} needs a value.`);
      index += 1;
      return next;
    };
    if (arg === "--port") {
      options.port = Number(value());
      if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65_535) throw new Error("--port must be 0-65535.");
    } else if (arg === "--host") {
      const host = value();
      const mapped = LOOPBACK.get(host);
      if (!mapped) throw new Error(`--host must be a loopback address (127.0.0.1, ::1 or localhost), not ${host}. Use an SSH tunnel to reach the server from another machine.`);
      options.host = mapped;
    } else if (arg === "--workspace") options.workspaces.push(resolve(cwd, value()));
    else if (arg === "--socket") options.socket = resolve(cwd, value());
    else if (arg === "--no-socket") options.socket = null;
    else if (arg === "--max-runs") {
      options.maxRuns = Number(value());
      if (!Number.isInteger(options.maxRuns) || options.maxRuns < 1 || options.maxRuns > 32) throw new Error("--max-runs must be 1-32.");
    } else throw new Error(`Unknown option: ${arg}`);
  }
  if (options.workspaces.length === 0) options.workspaces.push(cwd);
  return options;
}

async function runDevicesCommand(context: ServeCommandContext, argv: readonly string[]): Promise<number> {
  const store = new DevicesStore(serveStateDir(context.env));
  const [action, ...rest] = argv;
  if (action === "link" || action === "unlink") {
    const code = await runDeviceLinkCommand(context, store, new AccessStore(serveStateDir(context.env)), argv);
    if (code !== undefined) return code;
  }
  if (action === "list") {
    const file = await store.read();
    // Read only: listing devices never creates access.db (specs/serve-access-control.md).
    const users = await deviceUserNamesReadOnly(join(serveStateDir(context.env), "access.db"));
    for (const device of file.devices)
      context.stdout.write(`${device.id}  ${device.role.padEnd(5)}  ${device.name}${users.has(device.id) ? `  (user ${users.get(device.id)})` : ""}${device.revokedAt ? `  (revoked ${device.revokedAt})` : ""}\n`);
    if (file.devices.length === 0) context.stdout.write("No devices. `orvlet serve` creates the owner device on its first start.\n");
    return 0;
  }
  if (action === "add") {
    let name: string | undefined;
    let role: ServeRole | undefined;
    for (let index = 0; index < rest.length; index += 1) {
      if (rest[index] === "--name") name = rest[++index];
      else if (rest[index] === "--role") role = rest[++index] as ServeRole;
      else throw new Error(`Unknown option: ${rest[index]}`);
    }
    if (!name || !role || !SERVE_ROLES.includes(role)) throw new Error("devices add needs --name <name> and --role view|start|admin.");
    const { device, token } = await store.add(name, role);
    context.stdout.write(`Paired ${device.name} (${device.role}, ${device.id}). Its token is shown only now:\n${token}\n`);
    return 0;
  }
  if (action === "revoke" && rest[0]) {
    const device = await store.revoke(rest[0]);
    context.stdout.write(`Revoked ${device.name} (${device.id}); its grants are void.\n`);
    return 0;
  }
  if (action === "rotate-key") {
    await store.rotateSigningKey();
    context.stdout.write("The grant signing key was replaced; every earlier run grant is void.\n");
    return 0;
  }
  context.stderr.write(SERVE_USAGE);
  return 2;
}

function listen(server: Server, target: { port: number; host: string }): Promise<void> {
  return new Promise((resolveListen, reject) => {
    server.once("error", reject);
    const done = () => {
      server.off("error", reject);
      resolveListen();
    };
    server.listen(target.port, target.host, done);
  });
}

export async function runServeCommand(context: ServeCommandContext): Promise<number> {
  if (context.argv[0] === "--help" || context.argv[0] === "-h") {
    context.stdout.write(SERVE_USAGE);
    return 0;
  }
  if (context.argv[0] === "devices") return runDevicesCommand(context, context.argv.slice(1));
  if (context.argv[0] === "users" || context.argv[0] === "groups") {
    const access = new AccessStore(serveStateDir(context.env));
    const run = context.argv[0] === "users" ? runUsersCommand : runGroupsCommand;
    const code = await run(context, access, context.argv.slice(1));
    if (code !== undefined) return code;
    context.stderr.write(SERVE_USAGE);
    return 2;
  }
  const options = parseServeOptions(context.argv, context.cwd());
  const workspaces: string[] = [];
  for (const workspace of options.workspaces) {
    const real = await realpath(workspace).catch(() => undefined);
    if (!real || !(await stat(real)).isDirectory()) throw new Error(`The workspace folder does not exist: ${workspace}`);
    workspaces.push(real);
  }
  const stateDir = serveStateDir(context.env);
  await ensurePrivateDir(stateDir);
  const config = await readServeConfig(context.env);
  const store = new DevicesStore(stateDir);
  await store.ensureOwnerToken();
  await store.signingKey();
  const auth = new ServeAuthenticator(store);
  const runs = new ServeRunManager({ env: context.env, workspaces, maxRuns: options.maxRuns, version: context.version });
  const socketPath = options.socket === null ? undefined : (options.socket ?? (await defaultSocketPath(stateDir)));
  if (socketPath) await claimSocketPath(socketPath);
  let port = options.port;
  const sidecarContext = { auth, env: context.env, url: "", socket: socketPath };
  const sidecars = new SidecarSupervisor(config.sidecars, sidecarContext);
  const log = (line: string) => context.stderr.write(`orvlet serve: ${line}\n`);
  // The dot's own research schedule on this machine (specs/headless-server.md), off unless serve.json turns it on.
  const dotSchedule = new DotResearchSchedule({
    enabled: config.dot.research,
    env: context.env,
    auth,
    runs,
    log,
    stateFile: join(stateDir, "dot-research.json"),
  });
  const workflowEngine = new ServerWorkflowEngine(
    new ServerWorkflowStore(join(stateDir, "server-workflows", "state.json")),
    { workspacePath: workspaces[0]! },
  );
  const api = new ServeApi({
    auth,
    runs,
    sidecars,
    env: context.env,
    workspaces,
    version: context.version,
    access: new ServeAccessControl(join(stateDir, "access.db")),
    dotSchedule,
    workflowEngine,
  });
  // Local video jobs on the user's declared video-model routes (specs/local-video-endpoint.md).
  const videos = new ServeVideoJobs({ root: join(stateDir, "videos"), routesFile: defaultRoutesFile(context.env), env: context.env, log });
  await videos.init();
  const http = createServeHttpServer({ api, auth, port: () => port, videos });
  await listen(http, { port: options.port, host: options.host });
  const address = http.address();
  port = typeof address === "object" && address ? address.port : options.port;
  const url = `http://${options.host === "::1" ? "[::1]" : options.host}:${port}`;
  sidecarContext.url = url;
  let rpc: NetServer | undefined;
  const rpcSockets = new Set<import("node:net").Socket>();
  if (socketPath) {
    rpc = createServeRpcServer({ api, auth });
    rpc.on("connection", (socket) => {
      rpcSockets.add(socket);
      socket.once("close", () => rpcSockets.delete(socket));
    });
    await listenPrivateSocket(rpc, socketPath);
  }
  const serverFile = join(stateDir, "server.json");
  await writeJsonFileAtomic(serverFile, { pid: process.pid, url, socket: socketPath ?? null, startedAt: new Date().toISOString() });
  const routines = new RoutineScheduler(config.routines, { auth, runs, log });
  sidecars.startAll();
  routines.start();
  dotSchedule.start();
  context.stdout.write(`Orvlet server listening on ${url} (dashboard ${url}/)${socketPath ? `, socket ${socketPath}` : ""}\n`);
  context.stdout.write(`Owner token: ${store.ownerTokenPath}\n`);

  await new Promise<void>((resolveStop) => {
    const stop = () => resolveStop();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    context.stopSignal?.addEventListener("abort", stop, { once: true });
  });
  log("stopping");
  // New work is refused with `shutting_down` while the runs end and their streams still answer.
  runs.beginShutdown();
  routines.stop();
  dotSchedule.stop();
  await runs.closeAll().catch(() => undefined);
  http.closeAllConnections();
  for (const socket of rpcSockets) socket.destroy();
  await Promise.allSettled([
    new Promise((done) => http.close(done)),
    rpc ? new Promise((done) => rpc!.close(done)) : Promise.resolve(),
    videos.close(),
    sidecars.stopAll(),
  ]);
  await rm(serverFile, { force: true });
  if (socketPath) await rm(socketPath, { force: true });
  return 0;
}
