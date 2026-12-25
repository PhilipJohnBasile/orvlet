// specs/orvlet-engine-lan-sharing.md, "Verification" (ledger row 476). Opt-in; skipped unless all
// four are set:
//
//   ORVLET_ENGINE_TEST_BINARY=<built or installed orvlet-engine> \
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home whose Hugging Face cache holds mlx-community/Qwen3-0.6B-4bit> \
//   ORVLET_ENGINE_LAN_TEST_ADDRESS=<one current private or Tailscale IPv4 address of this Mac> \
//   ORVLET_ENGINE_LAN_PEER_DOCKER_CONTEXT=<Docker context whose daemon runs in a VM with its own address> \
//   [ORVLET_ENGINE_LAN_PEER_IMAGE=node:22-bookworm-slim]   # must already be present in the VM
//   [ORVLET_ENGINE_LAN_PEER_SCHEMES=http,https]   # which shares to check, in order
//   [ORVLET_ENGINE_LAN_PEER_EVIDENCE=<file for a JSON summary without the key>] \
//   pnpm exec tsx --test tests/orvlet-engine-lan-sharing-peer-acceptance-vm.test.ts
//
// Before sharing, the test reads the VM's route to the address. A colima VM reaches this Mac's en0
// address through lima's user-mode NAT by default, which relays the connection from this Mac itself
// (the share would see this Mac as its client, and the test fails that on purpose). The test then
// adds a host route in the VM only (`ip route replace <address>/32 via <this Mac on the VM's bridge>
// dev <bridge link>`, through a privileged container entering the VM's namespaces) and removes it
// afterwards. Over that routed path the HTTPS listener, which is interface-scoped, is expected not to
// answer; the test checks exactly that instead of running the helper over HTTPS (see the spec).
//
// Main's LAN sharing code drives the real engine (real local model, Bonjour off) to share on the
// given address over HTTP and then HTTPS. The unchanged second-device helper
// scripts/orvlet-engine-lan-sharing-peer-acceptance.mjs runs on another host, a container on a VM's
// host network, under a pseudo-terminal (util-linux `script`), and this test answers its prompts
// the way the owner would. The LAN key reaches the helper only at its hidden prompt. The client list
// must name the VM's own address, which must not be one of this Mac's addresses, so traffic relayed
// by a proxy on this Mac fails rather than passing as another host. A VM is not the owner's physical
// network and not the packaged app; see the spec for what this does not prove. Never pulls images
// and never downloads models; the key is a fresh random one sealed by a test-only cipher.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { orvletEngineLanBaseUrl, orvletEngineLanViewSchema } from "../packages/shared/src/orvlet-engine-lan.ts";
import { buildOrvletEngineOptions, createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import { createOrvletEngineLanSharing } from "../packages/desktop/src/main/orvletEngineLanSharing.ts";
import {
  classifyPeerPath,
  httpsListenerAnswers,
  parseProcNetRoute,
  type PeerPath,
  routedHttpsEvidence,
  VM_PEER_LABEL,
  VM_PEER_NOT_EVIDENCE_OF,
} from "./fixtures/lan-peer-vm-path.ts";
import { closedPort, connectOutcome, createVmPeer, thisMacIPv4 } from "./fixtures/lan-peer-vm-docker.ts";

const engineBinary = process.env.ORVLET_ENGINE_TEST_BINARY?.trim();
const modelHome = process.env.ORVLET_ENGINE_TEST_MODEL_HOME?.trim();
const lanAddress = process.env.ORVLET_ENGINE_LAN_TEST_ADDRESS?.trim();
const dockerContext = process.env.ORVLET_ENGINE_LAN_PEER_DOCKER_CONTEXT?.trim();
const peerImage = process.env.ORVLET_ENGINE_LAN_PEER_IMAGE?.trim() || "node:22-bookworm-slim";
const evidencePath = process.env.ORVLET_ENGINE_LAN_PEER_EVIDENCE?.trim();
/** Which shares to check, in order (default both). */
const schemes = (process.env.ORVLET_ENGINE_LAN_PEER_SCHEMES?.trim() || "http,https")
  .split(",")
  .map((value) => value.trim())
  .filter((value): value is "http" | "https" => value === "http" || value === "https");
const MODEL = process.env.ORVLET_ENGINE_TEST_MODEL?.trim() || "mlx-community/Qwen3-0.6B-4bit";
const logger = { info: () => {}, warn: () => {} };

/** Test-only sealing: reversible, never used for a real key (the product uses Electron safeStorage). */
const testEncryption = {
  encrypt: async (plaintext: string) => `test-sealed:${Buffer.from(plaintext, "utf8").toString("base64")}`,
  decrypt: async (ciphertext: string) => Buffer.from(ciphertext.replace(/^test-sealed:/, ""), "base64").toString("utf8"),
};

test(
  "a VM peer on the same Mac passes the shipped peer acceptance helper over HTTP and HTTPS",
  {
    skip:
      engineBinary && modelHome && lanAddress && dockerContext
        ? false
        : "set ORVLET_ENGINE_TEST_BINARY, ORVLET_ENGINE_TEST_MODEL_HOME, ORVLET_ENGINE_LAN_TEST_ADDRESS and ORVLET_ENGINE_LAN_PEER_DOCKER_CONTEXT",
    timeout: 900_000,
  },
  async (t) => {
    const { inPeer, peerNetwork, vmRoute, runHelper, PEER_REFUSALS, PEER_REFUSED } = createVmPeer(dockerContext!, peerImage);
    const root = await mkdtemp(join(tmpdir(), "orvlet-lan-peer-vm-"));
    const supervisor = createOrvletEngineSupervisor({
      executablePath: engineBinary!,
      env: {},
      logger,
      engineOptions: () => ({ ...buildOrvletEngineOptions({}, join(root, "data"), modelHome!), idleUnloadSeconds: 900 }),
      startTimeoutMs: 60_000,
    });
    const sharing = createOrvletEngineLanSharing({
      engine: supervisor,
      filePath: join(root, "engine-lan-sharing.json"),
      encryption: testEncryption,
      networkInterfaces: () => networkInterfaces(),
      hostName: () => hostname(),
      logger,
    });
    t.after(async () => {
      await sharing.stop().catch(() => undefined);
      await supervisor.dispose().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    });

    const mac = thisMacIPv4();
    const network = await peerNetwork();
    const peerAddresses = network.interfaces.map((entry) => entry.address);
    assert.ok(peerAddresses.length > 0, "the VM reports its own addresses");
    assert.ok(peerAddresses.every((address) => !mac.has(address)), `the VM's addresses ${peerAddresses} are not this Mac's`);
    let path: PeerPath = classifyPeerPath({ routes: parseProcNetRoute(network.routeTable), peerAddresses: network.interfaces, shareAddress: lanAddress!, macAddresses: mac });
    const pathBefore = path;
    let addedRoute: { destination: string; via: string; iface: string } | undefined;
    if (path.kind === "needs-route") {
      // The VM's packets would go through a NAT relay on this Mac; send them to this Mac directly.
      addedRoute = path.add;
      await vmRoute("replace", addedRoute);
      t.after(async () => {
        await vmRoute("del", addedRoute!).catch(() => undefined);
      });
      const rerouted = await peerNetwork();
      path = classifyPeerPath({ routes: parseProcNetRoute(rerouted.routeTable), peerAddresses: rerouted.interfaces, shareAddress: lanAddress!, macAddresses: mac });
      assert.equal(path.kind, "routed", `after the host route the VM sends to this Mac directly: ${JSON.stringify(path)}`);
    }
    assert.ok(path.kind === "direct" || path.kind === "routed", `the VM reaches ${lanAddress} without a relay: ${JSON.stringify(path)}`);

    const view = await sharing.view();
    assert.ok(view.interfaces.some((entry) => entry.address === lanAddress), `${lanAddress} is one of this Mac's sharing addresses`);
    assert.equal(view.status.enabled, false, "nothing listens on the network before sharing is turned on");

    await supervisor.load(MODEL);
    const loaded = supervisor.state().status?.model?.id;
    assert.ok(loaded, "the engine loaded the model");

    const preferred = 47_832 + Math.floor(Math.random() * 400) * 10;
    const evidence: Record<string, unknown> = {
      peer: VM_PEER_LABEL,
      notEvidenceOf: VM_PEER_NOT_EVIDENCE_OF,
      lanAddress,
      pathBefore,
      path,
      addedRoute: addedRoute ?? null,
      peerAddresses,
      model: loaded,
      engineBinary,
      image: peerImage,
      schemes,
      runs: [] as unknown[],
    };

    assert.ok(schemes.length > 0, "ORVLET_ENGINE_LAN_PEER_SCHEMES names http and/or https");
    for (const scheme of schemes) {
      const started = orvletEngineLanViewSchema.parse(
        await sharing.start({ address: lanAddress!, port: preferred, advertise: false, advertiseOpenAI: false, https: scheme === "https" }),
      );
      const status = started.status;
      assert.equal(status.enabled, true);
      assert.equal(status.scheme, scheme);
      assert.equal(status.address, lanAddress);
      assert.deepEqual(status.advertised, [], "Bonjour stays off");
      const baseUrl = orvletEngineLanBaseUrl(status)!;
      assert.equal(baseUrl, `${scheme}://${lanAddress}:${status.port}/v1`);
      if (scheme === "https" && !httpsListenerAnswers(path)) {
        // Routed path: the packets arrive on the VM's bridge, not on the interface that owns the
        // address, and the interface-scoped HTTPS listener never answers them. Check exactly that
        // (this Mac connects, the VM's SYN goes unanswered) rather than run the helper.
        const fromThisMac = await connectOutcome(lanAddress!, status.port!);
        const fromVm = await inPeer(PEER_REFUSED, [lanAddress!, String(status.port)]);
        assert.equal(fromThisMac, "connected", `this Mac reaches the HTTPS share on ${lanAddress}:${status.port}`);
        assert.equal(fromVm.outcome, "timeout", `the interface-scoped HTTPS listener does not answer a routed peer: ${JSON.stringify(fromVm)}`);
        (evidence.runs as unknown[]).push(
          routedHttpsEvidence({
            baseUrl,
            port: status.port!,
            observed: { fromThisMac, fromVm: { refused: fromVm.refused === true, outcome: String(fromVm.outcome) } },
          }),
        );
        continue;
      }
      const key = await sharing.revealKey();
      const pem = scheme === "https" ? await sharing.certificatePem() : undefined;
      const fingerprint = scheme === "https" ? started.certificate?.fingerprint : undefined;
      if (scheme === "https") assert.ok(fingerprint, "Settings shows the certificate's fingerprint");

      const helper = await runHelper({ baseUrl, key, model: loaded!, pem, expectedFingerprint: fingerprint });
      assert.doesNotMatch(helper.transcript, /orvlet-lan-[0-9a-f]{64}/u, "the key never appears in the helper's output");
      assert.equal(helper.exitCode, 0, `the helper passed over ${scheme}:\n${helper.transcript}`);
      assert.match(helper.transcript, new RegExp(`Peer acceptance passed for ${loaded!.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`, "u"));
      if (scheme === "https") assert.equal(helper.fingerprintPrinted, fingerprint, "the helper saw the certificate Settings shows");

      const checked = await inPeer(PEER_REFUSALS, [`${baseUrl}/`, pem ? Buffer.from(pem, "utf8").toString("base64") : ""], key);
      assert.equal(checked.noKey, 401, JSON.stringify(checked));
      assert.equal(checked.wrongKey, 401, JSON.stringify(checked));
      assert.equal(checked.origin, 403, JSON.stringify(checked));
      assert.equal(checked.health, 403, JSON.stringify(checked));
      assert.equal(checked.unloaded, 404, JSON.stringify(checked));
      if (scheme === "https") assert.match(String(checked.plainToTls), /^error:/u, `plain HTTP to the HTTPS port fails: ${checked.plainToTls}`);

      const during = orvletEngineLanViewSchema.parse(await sharing.view());
      const clients = during.status.clients;
      assert.ok(clients.every((client) => !mac.has(client.address)), `no client is this Mac itself: ${JSON.stringify(clients)}`);
      const client = clients.find((entry) => peerAddresses.includes(entry.address));
      assert.ok(client, `the client list names the VM's address: ${JSON.stringify(clients)}`);
      assert.ok(client.requests >= 2 && client.refused >= 2, JSON.stringify(client));

      (evidence.runs as unknown[]).push({
        scheme,
        baseUrl,
        preferredPort: preferred,
        port: status.port,
        advertised: status.advertised,
        certificateFingerprint: fingerprint ?? null,
        helperExitCode: helper.exitCode,
        helperFingerprintPrinted: helper.fingerprintPrinted ?? null,
        helperAnswers: helper.answered,
        helperTranscript: helper.transcript.slice(0, 6000),
        refusals: checked,
        clients,
      });
    }

    const port = orvletEngineLanViewSchema.parse(await sharing.view()).status.port!;
    const stopped = await sharing.stop();
    assert.equal(stopped.status.enabled, false);
    // This Mac has no listener on the share's address and port any more.
    const local = await connectOutcome(lanAddress!, port);
    assert.equal(local, "ECONNREFUSED", `after Stop sharing nothing on this Mac listens on ${lanAddress}:${port}: ${local}`);
    const after = await inPeer(PEER_REFUSED, [lanAddress!, String(port)]);
    if (after.refused !== true) {
      // Some virtual paths drop a connection to a closed port instead of refusing it (observed for a
      // VM reaching this Mac's en0 address routed over the vmnet bridge). Accept a timeout only when
      // a port this Mac shows closed on the same address behaves identically from the VM, so the
      // timeout is the path's closed-port behavior and not a listener that stopped answering.
      assert.equal(after.outcome, "timeout", `after Stop sharing the VM cannot connect: ${JSON.stringify(after)}`);
      const controlPort = await closedPort(lanAddress!, port);
      const control = await inPeer(PEER_REFUSED, [lanAddress!, String(controlPort)]);
      assert.deepEqual(
        control,
        after,
        `a closed control port ${controlPort} answers the VM the same way as the stopped share: ${JSON.stringify(control)}`,
      );
      evidence.afterStopControl = { port: controlPort, ...control };
    }
    evidence.afterStopFromThisMac = local;
    evidence.afterStop = after;
    evidence.observedAt = new Date().toISOString();
    if (evidencePath) await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
  },
);
