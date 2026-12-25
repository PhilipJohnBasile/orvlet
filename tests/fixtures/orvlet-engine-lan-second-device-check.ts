// Owner-present second-device check for Engine LAN sharing (specs/orvlet-engine-lan-sharing.md,
// "Network peer and second-device check" and "Result and exit status"; parity ledger row 534). Run
// on the sharing Mac, from the repository root:
//
//   pnpm exec tsx tests/fixtures/orvlet-engine-lan-second-device-check.ts \
//     [--address 192.168.x.y] [--engine <orvlet-engine>] [--model-home <home>] [--model <id>] \
//     [--wait 600] [--receipt <file.json>]
//
// It starts the same share the app starts (Main's LAN sharing code driving the real engine with a
// real local model; Bonjour off; a fresh key sealed by a test-only cipher in a temporary folder),
// prints the base URL, the key and two curl commands for the other device, then waits until the
// engine's own request log shows, from one address that is not this Mac's, a models list AND a
// chat completion both answered 200. It then stops sharing, checks that this Mac is refused,
// binds a probe on the share's address and port and asks for the models curl once more from the
// other device (the probe must see that device), and writes a JSON receipt without the key.
// Exit 0 only for PASS (same subnet, Wi-Fi/Ethernet interface); 3 for PASS_NOT_SAME_LAN; 1 for
// INCOMPLETE, NO_PEER or FAIL_AFTER_STOP; 130 for INTERRUPTED; 2 for a setup error.
// The key is printed on this terminal only, is valid only for this run, and is deleted afterwards.
// Never downloads anything. Ctrl-C stops sharing.
import { writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { startAfterStopPortProbe, type AfterStopPortProbe } from "./orvlet-engine-lan-after-stop-probe.ts";
import { assessSecondDevice, peerRequests, qualifies, type LanRequestEntry } from "./orvlet-engine-lan-second-device-assess.ts";
import { startLanShareSession, type LanShareSession } from "./orvlet-engine-lan-share-session.ts";

const DEFAULT_ENGINE = "/Applications/Orvlet.app/Contents/Resources/orvlet-engine/orvlet-engine";
const DEFAULT_MODEL = "mlx-community/Qwen3-0.6B-4bit";

function isPrivateIPv4(address: string): boolean {
  const [a, b] = address.split(".").map(Number);
  return a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) || (a === 100 && b! >= 64 && b! <= 127);
}

/** The interface name and netmask that hold `address`, or null. */
function servingInterface(address: string): { name: string; netmask: string } | null {
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    const entry = (entries ?? []).find((candidate) => candidate.family === "IPv4" && candidate.address === address);
    if (entry) return { name, netmask: entry.netmask };
  }
  return null;
}

/** Prefers a Wi-Fi/Ethernet (en<N>) private address, the kind a second device on the LAN reaches. */
function defaultAddress(): string | undefined {
  const candidates = Object.entries(networkInterfaces()).flatMap(([name, entries]) =>
    (entries ?? []).filter((entry) => entry.family === "IPv4" && isPrivateIPv4(entry.address)).map((entry) => ({ name, address: entry.address })),
  );
  return (candidates.find((candidate) => /^en\d+$/u.test(candidate.name)) ?? candidates[0])?.address;
}

function refuses(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    socket.setTimeout(3_000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "ECONNREFUSED"));
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      address: { type: "string" },
      engine: { type: "string", default: DEFAULT_ENGINE },
      "model-home": { type: "string", default: homedir() },
      model: { type: "string", default: DEFAULT_MODEL },
      wait: { type: "string", default: "600" },
      receipt: { type: "string" },
    },
  });
  const engine = values.engine!;
  if (!existsSync(engine)) {
    process.stderr.write(`No engine at ${engine}. Pass --engine <path to orvlet-engine>.\n`);
    return 2;
  }
  const cacheFolder = join(values["model-home"]!, ".cache", "huggingface", "hub", `models--${values.model!.replace("/", "--")}`);
  if (!existsSync(cacheFolder)) {
    process.stderr.write(`The model ${values.model} is not in ${cacheFolder}. Pass --model-home or --model; nothing is downloaded.\n`);
    return 2;
  }
  const address = values.address ?? defaultAddress();
  if (!address) {
    process.stderr.write("This Mac has no private IPv4 address. Join the network, or pass --address.\n");
    return 2;
  }
  const waitSeconds = Math.max(60, Math.min(3_600, Number(values.wait) || 600));
  const iface = servingInterface(address);

  process.stdout.write(`Loading ${values.model} and sharing it on ${address} (${iface?.name ?? "unknown interface"}, Bonjour off)…\n`);
  const session: LanShareSession = await startLanShareSession({ engineBinary: engine, modelHome: values["model-home"]!, lanAddress: address, model: values.model! });
  let interrupted = false;
  process.once("SIGINT", () => {
    interrupted = true;
  });
  const started = new Date();
  try {
    const { baseUrl, key, loadedModel } = session;
    const chatBody = JSON.stringify({ model: loadedModel, messages: [{ role: "user", content: "Hi" }], max_tokens: 16 });
    const modelsCurl = `curl -H "Authorization: Bearer ${key}" ${baseUrl}/models`;
    process.stdout.write(
      [
        "",
        `Sharing is on: ${baseUrl}`,
        `Model: ${loadedModel}`,
        `Key (valid only while this check runs): ${key}`,
        "",
        "On the OTHER device (a separate Mac or Linux computer on the same Wi-Fi or Ethernet), in a terminal run:",
        "",
        `  ${modelsCurl}`,
        "",
        `  curl -H "Authorization: Bearer ${key}" -H "content-type: application/json" -d '${chatBody}' ${baseUrl}/chat/completions`,
        "",
        "The first lists the model; the second returns a short answer. Both are needed.",
        `Waiting up to ${waitSeconds} s for both from another address (Ctrl-C stops sharing)…`,
        "",
      ].join("\n"),
    );

    const own = session.ownAddresses;
    const deadline = Date.now() + waitSeconds * 1_000;
    let entries: LanRequestEntry[] = await session.requestLog();
    let lastShown = "";
    const peerReady = () => peerRequests(entries, own).some(qualifies);
    while (!peerReady() && !interrupted && Date.now() < deadline) {
      await sleep(2_000);
      entries = await session.requestLog();
      const shown = peerRequests(entries, own)
        .map((peer) => `${peer.address}: models ${peer.models}, chat ${peer.chat} (answered 200), ${peer.served} served`)
        .join("; ");
      if (shown && shown !== lastShown) process.stdout.write(`  seen ${shown}\n`);
      lastShown = shown;
    }
    entries = await session.requestLog();
    const clients = await session.clients();
    const ownSeen = clients.filter((client) => own.has(client.address));
    const port = session.status.port!;
    const stopped = await session.close();
    const listening = !(await refuses(address, port));

    // After Stop: a probe on the share's exact address and port must see the peer's next request.
    const candidate = peerRequests(entries, own).filter(qualifies);
    let probe: AfterStopPortProbe | undefined;
    let probeError = "";
    if (candidate.length > 0 && !interrupted && !listening) {
      probe = await startAfterStopPortProbe(address, port).catch((error: NodeJS.ErrnoException) => {
        probeError = error.code ?? error.message;
        return undefined;
      });
    }
    if (probe) {
      const addresses = new Set(candidate.map((peer) => peer.address));
      process.stdout.write(
        [
          "",
          `Sharing stopped. Now run the first command once more on the other device:`,
          "",
          `  ${modelsCurl}`,
          "",
          "It should print a line starting with orvlet-row534-after-stop-probe (this check answering, not the engine).",
          `Waiting up to ${Math.min(waitSeconds, 300)} s…`,
          "",
        ].join("\n"),
      );
      const probeDeadline = Date.now() + Math.min(waitSeconds, 300) * 1_000;
      while (!probe.remotes.some((remote) => addresses.has(remote)) && !interrupted && Date.now() < probeDeadline) await sleep(500);
      await probe.close();
    }
    const assessment = assessSecondDevice({
      servingAddress: address,
      servingInterface: iface,
      entries,
      ownAddresses: own,
      interrupted,
      stoppedEnabled: stopped.stoppedEnabled,
      listeningAfterStop: listening,
      probeBound: probe !== undefined,
      probeRemotes: probe?.remotes ?? [],
    });
    if (probeError) assessment.reasons.push(`probe bind error: ${probeError}`);
    const result = {
      result: assessment.result,
      exitCode: assessment.exitCode,
      reasons: assessment.reasons,
      started: started.toISOString(),
      finished: new Date().toISOString(),
      engine,
      model: loadedModel,
      servingAddress: address,
      servingInterface: iface,
      servingInterfaceIsWifiOrEthernet: assessment.servingInterfaceIsWifiOrEthernet,
      baseUrl,
      bonjour: session.status.advertised,
      peer: assessment.peer,
      peers: assessment.peers,
      engineLanRequests: entries,
      allClients: clients.map(({ address: peer, requests, refused }) => ({ address: peer, requests, refused })),
      requestsFromThisMac: ownSeen.length,
      thisMacAddresses: [...own],
      listeningAfterStop: listening,
      afterStopProbe: { bound: probe !== undefined, remotes: probe?.remotes ?? [], sawPeer: assessment.afterStopProbeSawPeer },
    };
    if (values.receipt) await writeFile(values.receipt, `${JSON.stringify(result, null, 2)}\n`);
    const summary: Record<typeof assessment.result, string> = {
      PASS: `PASS: ${assessment.peer?.address} on the same LAN listed the model and got a chat completion; after Stop the share was gone.`,
      PASS_NOT_SAME_LAN: `PASS_NOT_SAME_LAN: ${assessment.peer?.address} reached the share, but this is not same-LAN evidence.`,
      INCOMPLETE: "INCOMPLETE: another device made requests, but not both a models list and a chat completion answered 200.",
      NO_PEER: "NO_PEER: no other device had a request served.",
      FAIL_AFTER_STOP: "FAIL_AFTER_STOP: the share's end was not confirmed from the other device.",
      INTERRUPTED: "INTERRUPTED.",
    };
    process.stdout.write(`\n${summary[assessment.result]} Sharing stopped.\n`);
    for (const reason of assessment.reasons) process.stdout.write(`  - ${reason}\n`);
    if (assessment.result === "NO_PEER" || assessment.result === "INCOMPLETE") {
      process.stdout.write("Check that both devices are on the same network, that the router does not isolate Wi-Fi clients, and that the key was copied whole.\n");
    }
    if (assessment.peer && probe) {
      process.stdout.write("Optional last step: run the first command once more; it should now fail (connection refused or timed out).\n");
    }
    if (values.receipt) process.stdout.write(`Receipt (no key): ${values.receipt}\n`);
    return assessment.exitCode;
  } finally {
    await session.close();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`Second-device check failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
