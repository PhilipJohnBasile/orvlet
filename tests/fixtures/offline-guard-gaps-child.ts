// Child process for tests/offline-guard-gaps.test.ts. It starts like an Orvlet agent (with the
// self-guarded marker in its environment), installs the offline guard with offline on and reports,
// as one JSON line, what its children and the less common Node network paths do.
import { execFile, spawn } from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import net from "node:net";
import { promisify } from "node:util";
import {
  createOfflineModeState,
  installNodeOfflineGuard,
  networkAuditFilePath,
  exemptSpawnFromOfflineWrap,
  OFFLINE_SELF_GUARDED_ENV,
} from "../../packages/shared/src/node/offline-guard.ts";

const [settingsFile, lanAddress] = process.argv.slice(2) as [string, string];
// A marker in this process's environment (as older Hosts set it) is removed and never honoured.
process.env[OFFLINE_SELF_GUARDED_ENV] = "1";

// The real UDP send is kept aside so a failing guard never sends a packet: the guard wraps this spy.
const udpSends: unknown[] = [];
dgram.Socket.prototype.send = function spySend(...args: unknown[]) {
  udpSends.push(args.slice(1));
} as never;
const realUdpConnect = dgram.Socket.prototype.connect;

const state = installNodeOfflineGuard({
  state: createOfflineModeState({ settingsFile, env: {} }),
  processLabel: "gaps",
  auditFile: networkAuditFilePath(settingsFile),
});
await state.ready;

const out: Record<string, unknown> = { offline: state.isOffline() };
out.markerLeftInEnvironment = process.env[OFFLINE_SELF_GUARDED_ENV] ?? null;

// Seatbelt cannot be nested: a child that can start sandbox-exec itself was not wrapped.
const NESTED = "/usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true && echo not-wrapped || echo wrapped";
const nestedSandbox = (env: NodeJS.ProcessEnv) =>
  promisify(execFile)("/bin/sh", ["-c", NESTED], { env }).then(
    ({ stdout }) => stdout.trim(),
    (error: Error) => `error:${error.message}`,
  );
out.childInheritingEnvironment = await nestedSandbox(process.env);
out.childWithForgedMarker = await nestedSandbox({ ...process.env, [OFFLINE_SELF_GUARDED_ENV]: "1" });
// Only the exact spawn the parent registered is exempt, and only once.
exemptSpawnFromOfflineWrap({ file: "/bin/sh", args: ["-c", NESTED] });
out.registeredSpawn = await nestedSandbox(process.env);
out.sameSpawnAgain = await nestedSandbox(process.env);
out.markerInChildEnvironment = await promisify(execFile)("/bin/sh", ["-c", `echo "[$${OFFLINE_SELF_GUARDED_ENV}]"`], {
  env: { ...process.env, [OFFLINE_SELF_GUARDED_ENV]: "stolen-token" },
}).then(({ stdout }) => stdout.trim());
// A real child that inherits the environment (like an MCP server) cannot leave this Mac: curl exits 7.
out.childCurl = await new Promise((resolve) => {
  const child = spawn("/usr/bin/curl", ["-s", "--max-time", "5", "http://192.0.2.1:9/"], { stdio: "ignore" });
  child.on("exit", (exitCode) => resolve(exitCode));
});

// c-ares queries go to the DNS server directly; the servers are loopback here so nothing leaves.
dns.setServers(["127.0.0.1:1"]);
const resolver = new dns.promises.Resolver({ timeout: 300, tries: 1 });
resolver.setServers(["127.0.0.1:1"]);
const code = (error: NodeJS.ErrnoException) => `error:${error.code}`;
out.resolverResolve4 = await resolver.resolve4("probe.example").then(() => "ok", code);
out.promisesResolveTxt = await dns.promises.resolveTxt("probe.example").then(() => "ok", code);
out.callbackResolve4 = await new Promise((resolve) =>
  dns.resolve4("probe.example", (error) => resolve(error ? code(error) : "ok")),
);
out.lookupService = await dns.promises.lookupService("192.0.2.1", 80).then(() => "ok", code);
out.callbackResolverReverse = await new Promise((resolve) => {
  const callbackResolver = new dns.Resolver({ timeout: 300, tries: 1 });
  callbackResolver.setServers(["127.0.0.1:1"]);
  callbackResolver.reverse("192.0.2.1", (error) => resolve(error ? code(error) : "ok"));
});

// UDP connect to an outside address is refused.
out.udpConnect = await new Promise((resolve) => {
  const socket = dgram.createSocket("udp4");
  socket.on("error", (error: NodeJS.ErrnoException) => {
    resolve(code(error));
    socket.close();
  });
  socket.connect(9, "192.0.2.1", () => {
    resolve("connected");
    socket.close();
  });
});
// A socket connected before (the real connect sends nothing) cannot send without an address.
out.udpSendOnConnectedSocket = await new Promise((resolve) => {
  const socket = dgram.createSocket("udp4");
  realUdpConnect.call(socket, 9, "192.0.2.1", () => {
    socket.send(Buffer.from("x"), (error?: Error | null) => {
      resolve(error ? code(error as NodeJS.ErrnoException) : "sent");
      socket.close();
    });
  });
});
out.udpSendsReachingTheNetwork = udpSends.length;

// A custom lookup that answers a loopback name with this Mac's LAN address.
out.customLookup = await new Promise((resolve) => {
  const socket = new net.Socket();
  socket.on("error", (error: NodeJS.ErrnoException) => resolve(code(error)));
  socket.on("connect", () => {
    resolve("connected");
    socket.destroy();
  });
  socket.connect({
    host: "localhost",
    port: 9,
    lookup: (_hostname: string, _options: unknown, callback: (error: null, address: string, family: number) => void) =>
      callback(null, lanAddress, 4),
  } as unknown as net.TcpSocketConnectOpts);
});

console.log(JSON.stringify(out));
state.close();
