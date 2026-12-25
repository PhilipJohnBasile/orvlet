// specs/orvlet-engine-lan-sharing.md, "Network peer and second-device check (ledger row 534)".
// Opt-in; skipped unless all four are set:
//
//   ORVLET_ENGINE_TEST_BINARY=<built or installed orvlet-engine> \
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home whose Hugging Face cache holds mlx-community/Qwen3-0.6B-4bit> \
//   ORVLET_ENGINE_LAN_TEST_ADDRESS=<one current private or Tailscale IPv4 address of this Mac> \
//   ORVLET_ENGINE_LAN_PEER_DOCKER_CONTEXT=<docker context whose daemon runs in a separate VM> \
//   [ORVLET_ENGINE_LAN_PEER_EXPECT_REFUSAL=1] \
//   pnpm exec tsx --test tests/orvlet-engine-lan-sharing-network-peer.test.ts
//
// With ORVLET_ENGINE_LAN_PEER_EXPECT_REFUSAL=1 the peer must see a refusal (curl exit 7) after Stop,
// not a timeout; use it with the address of the VM's own bridge (e.g. 192.168.64.1 on bridge100).
//
// A separate network peer: the share is started exactly as in the real-interface test, then every
// request comes from containers in another machine (a Linux VM on this Mac with its own kernel,
// network stack and address, e.g. a colima profile started with --network-address), so the engine
// accepts connections from an address that is not this Mac's. The peer runs the owner's steps
// (curl without the key, curl /v1/models, one curl chat completion) and the unchanged second-device
// helper scripts/orvlet-engine-lan-sharing-peer-acceptance.mjs at a real TTY driven by
// /usr/bin/expect. The engine's client list must name only the peer's address.
//
// This is a virtual peer on a host-only virtual network, not a second physical device on the
// same Wi-Fi/Ethernet LAN: it does not show router client isolation or the physical network path,
// and it must not be reported as second-device acceptance. Images are never pulled by the test
// (`--pull never`); pull them into that context first. The key reaches the containers only
// through the environment, never a command line on this Mac, and is never written to a receipt.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createConnection, createServer, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assessPeerAfterStop, startAfterStopPortProbe } from "./fixtures/orvlet-engine-lan-after-stop-probe.ts";
import { assessSecondDevice, peerRequests } from "./fixtures/orvlet-engine-lan-second-device-assess.ts";
import { startLanShareSession } from "./fixtures/orvlet-engine-lan-share-session.ts";

const engineBinary = process.env.ORVLET_ENGINE_TEST_BINARY?.trim();
const modelHome = process.env.ORVLET_ENGINE_TEST_MODEL_HOME?.trim();
const lanAddress = process.env.ORVLET_ENGINE_LAN_TEST_ADDRESS?.trim();
const dockerContext = process.env.ORVLET_ENGINE_LAN_PEER_DOCKER_CONTEXT?.trim();
const MODEL = process.env.ORVLET_ENGINE_TEST_MODEL?.trim() || "mlx-community/Qwen3-0.6B-4bit";
const NODE_IMAGE = process.env.ORVLET_ENGINE_LAN_PEER_NODE_IMAGE?.trim() || "node:22-alpine";
const CURL_IMAGE = process.env.ORVLET_ENGINE_LAN_PEER_CURL_IMAGE?.trim() || "curlimages/curl:8.11.1";
const receiptPath = process.env.ORVLET_ENGINE_LAN_PEER_RECEIPT?.trim();
const expectRefusal = process.env.ORVLET_ENGINE_LAN_PEER_EXPECT_REFUSAL?.trim() === "1";
const scriptsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "scripts");

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(command: string, args: string[], env: Record<string, string>, timeoutMs: number): Promise<Run> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    // Wait for "close" (all output read), but never longer than a moment after "exit": a grandchild
    // that outlived the child must not hold the test open through an inherited pipe.
    let settled = false;
    const settle = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    };
    child.once("close", (code) => settle(code));
    child.once("exit", (code) => setTimeout(() => settle(code), 2_000).unref());
  });
}

/** One container in the peer VM running a shell script with curl; the key arrives only by environment. */
function peerCurl(script: string, env: Record<string, string>): Promise<Run> {
  const names = Object.keys(env).flatMap((name) => ["-e", name]);
  return run(
    "docker",
    ["--context", dockerContext!, "run", "--rm", "--pull", "never", ...names, "--entrypoint", "sh", CURL_IMAGE, "-c", script],
    env,
    240_000,
  );
}

/** "refused" when nothing listens (ECONNREFUSED), "open" when something accepts, else the error code. */
function connectOutcome(host: string, port: number): Promise<string> {
  return new Promise((resolveOutcome) => {
    const socket = createConnection({ host, port });
    socket.setTimeout(3_000);
    socket.once("connect", () => {
      socket.destroy();
      resolveOutcome("open");
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolveOutcome("timeout");
    });
    socket.once("error", (error: NodeJS.ErrnoException) => resolveOutcome(error.code === "ECONNREFUSED" ? "refused" : String(error.code)));
  });
}

function redact(text: string, key: string): string {
  return text.split(key).join("<lan-key>");
}

test(
  "a separate network peer reaches the real engine's share on this Mac's LAN address and runs the owner's steps",
  {
    skip:
      engineBinary && modelHome && lanAddress && dockerContext
        ? false
        : "set ORVLET_ENGINE_TEST_BINARY, ORVLET_ENGINE_TEST_MODEL_HOME, ORVLET_ENGINE_LAN_TEST_ADDRESS and ORVLET_ENGINE_LAN_PEER_DOCKER_CONTEXT",
    timeout: 900_000,
  },
  async (t) => {
    const session = await startLanShareSession({ engineBinary: engineBinary!, modelHome: modelHome!, lanAddress: lanAddress!, model: MODEL });
    t.after(() => session.close());
    const { baseUrl, key, loadedModel } = session;
    assert.equal(session.status.address, lanAddress);
    assert.deepEqual(session.status.advertised, [], "Bonjour stays off");
    assert.equal((await session.clients()).length, 0, "no client before the peer");

    // The owner's curl steps, from the peer.
    const env = { ORVLET_LAN_KEY: key, ORVLET_LAN_BASE: baseUrl, ORVLET_LAN_MODEL: loadedModel };
    const curlRun = await peerCurl(
      [
        'printf "NOKEY=%s\\n" "$(curl -s -o /dev/null -w "%{http_code}" "$ORVLET_LAN_BASE/models")"',
        'printf "MODELS=%s\\n" "$(curl -s -H "Authorization: Bearer $ORVLET_LAN_KEY" "$ORVLET_LAN_BASE/models")"',
        'printf "CHAT=%s\\n" "$(curl -s -H "Authorization: Bearer $ORVLET_LAN_KEY" -H "content-type: application/json" ' +
          '-d "{\\"model\\":\\"$ORVLET_LAN_MODEL\\",\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":\\"Hi\\"}],\\"max_tokens\\":16}" ' +
          '"$ORVLET_LAN_BASE/chat/completions")"',
        'printf "PEER_ADDRESSES=%s\\n" "$(hostname -i 2>/dev/null)"',
      ].join("; "),
      env,
    );
    assert.equal(curlRun.code, 0, redact(curlRun.stderr, key));
    const field = (name: string) => curlRun.stdout.split("\n").find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
    assert.equal(field("NOKEY"), "401", "the peer without the key is refused");
    const listed = JSON.parse(field("MODELS")) as { data?: Array<{ id?: string }> };
    assert.ok(listed.data?.some((entry) => entry.id === loadedModel), field("MODELS"));
    const chat = JSON.parse(field("CHAT")) as { choices?: Array<{ message?: { content?: string } }> };
    const chatText = chat.choices?.[0]?.message?.content ?? "";
    assert.ok(chatText.trim().length > 0, field("CHAT").slice(0, 400));

    // The unchanged second-device helper at a real TTY in the peer.
    // Each multi-pattern expect block spans several lines: on one line Tcl expect would read the
    // whole braced block as a single glob pattern.
    const expectBlock = (...clauses: string[]) => ["expect {", ...clauses.map((clause) => `  ${clause}`), "}"].join("\n");
    const expectScript = [
      "set timeout 240",
      `spawn docker --context $env(ORVLET_PEER_CONTEXT) run --rm -it --pull never --name $env(ORVLET_PEER_NAME) -v $env(ORVLET_PEER_SCRIPTS):/peer:ro $env(ORVLET_PEER_IMAGE) node /peer/orvlet-engine-lan-sharing-peer-acceptance.mjs`,
      expectBlock('"Base URL" {}', "timeout { exit 2 }", "eof { exit 3 }"),
      "sleep 0.3",
      'send -- "$env(ORVLET_LAN_BASE)\\r"',
      expectBlock('"SEND KEY OVER HTTP to continue" {}', "timeout { exit 4 }", "eof { exit 5 }"),
      "sleep 0.3",
      'send -- "SEND KEY OVER HTTP\\r"',
      expectBlock('"LAN key (input hidden)" {}', "timeout { exit 6 }", "eof { exit 7 }"),
      "sleep 0.3",
      'send -- "$env(ORVLET_LAN_KEY)\\r"',
      expectBlock('"Peer acceptance passed" {}', '"Peer acceptance failed" { expect eof; exit 8 }', "timeout { exit 9 }", "eof { exit 10 }"),
      expectBlock("eof {}", "timeout { exit 11 }"),
      "catch wait result",
      "exit [lindex $result 3]",
    ].join("\n");
    // A named container, removed afterwards, so a timed-out run never leaves the helper running.
    const helperName = `orvlet-lan-peer-${randomBytes(6).toString("hex")}`;
    const helper = await run(
      "/usr/bin/expect",
      ["-c", expectScript],
      { ...env, ORVLET_PEER_CONTEXT: dockerContext!, ORVLET_PEER_SCRIPTS: scriptsDir, ORVLET_PEER_IMAGE: NODE_IMAGE, ORVLET_PEER_NAME: helperName },
      600_000,
    ).finally(() => run("docker", ["--context", dockerContext!, "rm", "-f", helperName], {}, 60_000).catch(() => undefined));
    const helperOutput = redact(helper.stdout + helper.stderr, key);
    assert.doesNotMatch(helper.stdout, new RegExp(key), "the helper never echoes the key");
    assert.equal(helper.code, 0, helperOutput.slice(-2000));
    assert.match(helperOutput, new RegExp(`Peer acceptance passed for ${loadedModel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

    // The engine saw only the peer: an address that is not this Mac's.
    const clients = await session.clients();
    const own = session.ownAddresses;
    assert.ok(clients.length > 0, "the client list names the peer");
    for (const client of clients) {
      assert.equal(isIP(client.address), 4, client.address);
      assert.equal(own.has(client.address), false, `${client.address} is not one of this Mac's addresses (${[...own].join(", ")})`);
    }
    const peer = clients[0]!;
    assert.ok(peer.requests >= 5 && peer.refused >= 1, JSON.stringify(clients));
    // The engine's own request log names the peer for both owner steps, each answered 200.
    const lanRequests = await session.requestLog();
    const logged = peerRequests(lanRequests, own);
    assert.deepEqual(
      logged.map((entry) => entry.address),
      [peer.address],
      JSON.stringify(lanRequests),
    );
    assert.ok(logged[0]!.models >= 1 && logged[0]!.chat >= 1, JSON.stringify(logged));
    const servingEntry = Object.entries(networkInterfaces())
      .map(([name, entries]) => ({ name, entry: (entries ?? []).find((candidate) => candidate.family === "IPv4" && candidate.address === lanAddress) }))
      .find((candidate) => candidate.entry);
    const servingInterface = servingEntry ? { name: servingEntry.name, netmask: servingEntry.entry!.netmask } : null;

    const stopped = await session.close();
    assert.equal(stopped.stoppedEnabled, false);
    // On this Mac the port must refuse outright: nothing listens on the address any more.
    const sharePort = session.status.port!;
    const onThisMac = await connectOutcome(lanAddress!, sharePort);
    // From the peer, positively: the test binds its own probe on the share's exact address and port
    // (possible only once the engine released it) and the peer's request to the share's URL must be
    // answered by the probe, seen from the peer's own address. Then, with the probe closed, the peer
    // gets no answer: curl exit 7 (refused) where the path carries resets, or 28 on a VM routed to the
    // Mac's en0 address through vmnet, which gets no reset for any closed port (the baseline shows it).
    const probe = await startAfterStopPortProbe(lanAddress!, sharePort).catch((error: NodeJS.ErrnoException) => {
      assert.fail(`after Stop sharing the probe could not bind ${lanAddress}:${sharePort}: ${error.code ?? error.message}`);
    });
    let probeBody = "";
    try {
      const whileProbing = await peerCurl('curl -s -m 10 "$ORVLET_LAN_BASE/models"', { ORVLET_LAN_BASE: baseUrl });
      probeBody = whileProbing.stdout;
    } finally {
      await probe.close();
    }
    const baselinePort = sharePort + 37;
    assert.equal(await connectOutcome(lanAddress!, baselinePort), "refused", `baseline port ${baselinePort} is closed on this Mac`);
    const after = await peerCurl(
      'curl -s -m 5 -o /dev/null "$ORVLET_LAN_BASE/models"; printf "EXIT=%s\\n" "$?"; ' +
        'curl -s -m 5 -o /dev/null "http://$ORVLET_LAN_HOST:$ORVLET_LAN_BASELINE_PORT/"; printf "BASELINE=%s\\n" "$?"',
      { ORVLET_LAN_BASE: baseUrl, ORVLET_LAN_HOST: lanAddress!, ORVLET_LAN_BASELINE_PORT: String(baselinePort) },
    );
    const afterExit = Number(/EXIT=(\d+)/.exec(after.stdout)?.[1]);
    const baselineExit = Number(/BASELINE=(\d+)/.exec(after.stdout)?.[1]);
    const afterStop = assessPeerAfterStop({
      onThisMac,
      probeBound: true,
      probeMarker: probe.marker,
      peerBodyWhileProbing: probeBody,
      probeRemotes: probe.remotes,
      peerAddress: peer.address,
      peerExitAfterProbeClosed: afterExit,
      peerBaselineExit: baselineExit,
      requireRefusal: expectRefusal,
    });
    assert.ok(afterStop.ok, `after Stop sharing: ${afterStop.reasons.join("; ")} (${after.stdout.trim()})`);
    // The second-device check's decision on this run: a VM peer is never PASS.
    const secondDevice = assessSecondDevice({
      servingAddress: lanAddress!,
      servingInterface,
      entries: lanRequests,
      ownAddresses: own,
      interrupted: false,
      stoppedEnabled: stopped.stoppedEnabled,
      listeningAfterStop: onThisMac !== "refused",
      probeBound: true,
      probeRemotes: probe.remotes,
    });
    assert.equal(secondDevice.result, "PASS_NOT_SAME_LAN", secondDevice.reasons.join("; "));
    assert.equal(secondDevice.exitCode, 3);

    if (receiptPath) {
      const helperLines = helperOutput
        .split(/\r?\n/)
        .filter((line) => /Checking the peer|Available model IDs|^\s+\d+\.|Sending one|Peer acceptance passed|confirm this peer/.test(line));
      await writeFile(
        receiptPath,
        `${JSON.stringify(
          {
            date: new Date().toISOString(),
            engineBinary,
            model: loadedModel,
            servingAddress: lanAddress,
            baseUrl,
            bonjour: session.status.advertised,
            dockerContext,
            images: { node: NODE_IMAGE, curl: CURL_IMAGE },
            peerReportedAddresses: field("PEER_ADDRESSES"),
            curl: { noKeyStatus: Number(field("NOKEY")), modelIds: listed.data?.map((entry) => entry.id), chatText },
            helper: { exitCode: helper.code, lines: helperLines },
            engineClients: clients,
            ownAddresses: [...own],
            afterStopOnThisMac: onThisMac,
            afterStopProbe: {
              bound: `${lanAddress}:${sharePort}`,
              peerGotProbeMarker: probeBody.trim() === probe.marker,
              probeRemotes: probe.remotes,
            },
            afterStopCurlExit: afterExit,
            afterStopClosedPortBaselineCurlExit: baselineExit,
            afterStopRefusalRequired: expectRefusal,
            servingInterface,
            engineLanRequests: lanRequests,
            secondDeviceAssessment: { result: secondDevice.result, exitCode: secondDevice.exitCode, reasons: secondDevice.reasons },
            note: "Virtual peer (separate Linux VM on a host-only virtual network), not a second physical device.",
          },
          null,
          2,
        )}\n`,
      );
    }
  },
);

// Regression tests for the after-Stop check (verifier report wf-r534-g1: a peer timeout equal to a
// closed-port baseline was accepted on its own). These run without the opt-in variables.
const fullAfterStopEvidence = {
  onThisMac: "refused",
  probeBound: true,
  probeMarker: "orvlet-row534-after-stop-probe-0123456789abcdef",
  peerBodyWhileProbing: "orvlet-row534-after-stop-probe-0123456789abcdef",
  probeRemotes: ["192.168.64.3"],
  peerAddress: "192.168.64.3",
  peerExitAfterProbeClosed: 28,
  peerBaselineExit: 28,
};

test("after Stop sharing, a peer timeout that only matches a closed-port baseline is not accepted without the probe", () => {
  const weak = assessPeerAfterStop({ ...fullAfterStopEvidence, probeBound: false, probeMarker: "", peerBodyWhileProbing: "", probeRemotes: [] });
  assert.equal(weak.ok, false);
  assert.ok(weak.reasons.some((reason) => /probe could not bind/.test(reason)), weak.reasons.join("; "));
  assert.ok(weak.reasons.some((reason) => /not answered by the probe/.test(reason)), weak.reasons.join("; "));
  assert.deepEqual(assessPeerAfterStop(fullAfterStopEvidence), { ok: true, reasons: [] });
  assert.equal(assessPeerAfterStop({ ...fullAfterStopEvidence, peerExitAfterProbeClosed: 7, peerBaselineExit: 7 }).ok, true);
});

test("after Stop sharing, a required refusal rejects a timeout even when it matches the baseline", () => {
  const timeout = assessPeerAfterStop({ ...fullAfterStopEvidence, requireRefusal: true });
  assert.equal(timeout.ok, false);
  assert.ok(timeout.reasons.some((reason) => /a refusal \(7\) is required/.test(reason)), timeout.reasons.join("; "));
  assert.equal(assessPeerAfterStop({ ...fullAfterStopEvidence, peerExitAfterProbeClosed: 7, peerBaselineExit: 7, requireRefusal: true }).ok, true);
  // A refusal never excuses missing probe evidence.
  assert.equal(
    assessPeerAfterStop({ ...fullAfterStopEvidence, peerExitAfterProbeClosed: 7, requireRefusal: true, probeRemotes: [] }).ok,
    false,
  );
});

test("after Stop sharing, the probe evidence must come from the peer and the exact port", () => {
  // The engine still answering (its 401 body) instead of the probe.
  assert.equal(assessPeerAfterStop({ ...fullAfterStopEvidence, peerBodyWhileProbing: '{"error":{"message":"Unauthorized"}}' }).ok, false);
  // The probe answered someone else (e.g. this Mac), not the peer the engine served.
  assert.equal(assessPeerAfterStop({ ...fullAfterStopEvidence, probeRemotes: ["192.168.4.50"] }).ok, false);
  assert.equal(assessPeerAfterStop({ ...fullAfterStopEvidence, peerAddress: "" }).ok, false);
  // Something still accepts on this Mac.
  assert.equal(assessPeerAfterStop({ ...fullAfterStopEvidence, onThisMac: "open" }).ok, false);
  // A timeout where a closed port is refused means the share's port is not closed like the others.
  assert.equal(assessPeerAfterStop({ ...fullAfterStopEvidence, peerExitAfterProbeClosed: 28, peerBaselineExit: 7 }).ok, false);
  // Any HTTP answer after the probe closed (curl exit 0) fails.
  assert.equal(assessPeerAfterStop({ ...fullAfterStopEvidence, peerExitAfterProbeClosed: 0 }).ok, false);
});

test("the after-Stop probe cannot bind while a listener holds the port, binds once it is released and answers with its marker", async () => {
  const holder = createServer((socket) => socket.end("engine"));
  await new Promise<void>((resolveListen) => holder.listen({ host: "127.0.0.1", port: 0 }, resolveListen));
  const port = (holder.address() as { port: number }).port;
  await assert.rejects(startAfterStopPortProbe("127.0.0.1", port), (error: NodeJS.ErrnoException) => error.code === "EADDRINUSE");
  await new Promise<void>((resolveClose) => holder.close(() => resolveClose()));
  assert.equal(await connectOutcome("127.0.0.1", port), "refused");
  const probe = await startAfterStopPortProbe("127.0.0.1", port);
  try {
    const body = await (await fetch(`http://127.0.0.1:${port}/v1/models`)).text();
    assert.equal(body, probe.marker);
    assert.match(probe.marker, /^orvlet-row534-after-stop-probe-[0-9a-f]{16}$/);
    assert.deepEqual(probe.remotes, ["127.0.0.1"]);
  } finally {
    await probe.close();
  }
  assert.equal(await connectOutcome("127.0.0.1", port), "refused");
});
