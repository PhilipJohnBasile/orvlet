// specs/orvlet-engine-lan-sharing.md, "Verification". Opt-in; skipped unless all four are set:
//
//   ORVLET_ENGINE_TEST_BINARY=<built or installed orvlet-engine> \
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home whose Hugging Face cache holds mlx-community/Qwen3-0.6B-4bit> \
//   ORVLET_ENGINE_LAN_TEST_ADDRESS=<one current private or Tailscale IPv4 address of this Mac> \
//   ORVLET_ENGINE_LAN_PEER_SHELL="ssh user@other-mac.local sh -s"   # or "colima ssh -p <profile> -- sh -s"
//   [ORVLET_ENGINE_LAN_PEER_EVIDENCE=<file for a JSON summary without the key or PEM>] \
//   pnpm exec tsx --test tests/orvlet-engine-lan-sharing-https-peer.test.ts
//
// Main's LAN sharing code makes the HTTPS certificate with the real /usr/bin/openssl and drives the
// real engine (real local model, Bonjour off) to share over HTTPS on the given address. Another
// machine then talks to it with its own curl/openssl: the peer command receives a POSIX sh script
// on standard input (the exported PEM and the LAN key travel only there, never on a command line)
// and reports results as `ORVLET_PEER <name> <value>` lines. The client list must name the peer's
// own source address, which must not be one of this Mac's addresses, so a peer whose traffic is
// relayed by a process on this Mac (a NAT proxy) fails rather than passing as a separate device.
// A VM on this Mac is a separate OS, TLS stack and source address, not the owner's physical
// network; only a peer on another physical device clears the real-device gate. The share must be
// on the address of the interface the peer's traffic arrives on (the spec's "Interface limit"):
// for a colima VM started with --network-address that is the bridge100 address (192.168.64.1),
// for a device on the Wi-Fi network it is this Mac's Wi-Fi address. Never downloads
// anything; the key is a fresh random one sealed by a test-only cipher.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { orvletEngineLanBaseUrl, orvletEngineLanViewSchema } from "../packages/shared/src/orvlet-engine-lan.ts";
import { buildOrvletEngineOptions, createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import { createOrvletEngineLanSharing, describeCertificate } from "../packages/desktop/src/main/orvletEngineLanSharing.ts";

const engineBinary = process.env.ORVLET_ENGINE_TEST_BINARY?.trim();
const modelHome = process.env.ORVLET_ENGINE_TEST_MODEL_HOME?.trim();
const lanAddress = process.env.ORVLET_ENGINE_LAN_TEST_ADDRESS?.trim();
const peerShell = process.env.ORVLET_ENGINE_LAN_PEER_SHELL?.trim();
const evidencePath = process.env.ORVLET_ENGINE_LAN_PEER_EVIDENCE?.trim();
const MODEL = process.env.ORVLET_ENGINE_TEST_MODEL?.trim() || "mlx-community/Qwen3-0.6B-4bit";
const PEER_TIMEOUT_MS = 240_000;
/** The second-device helper the owner runs on another device; the peer runs it unchanged. */
const PEER_CHECK_SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "orvlet-engine-lan-https-peer-check.sh");
const logger = { info: () => {}, warn: () => {} };

/** Test-only sealing: reversible, never used for a real key (the product uses Electron safeStorage). */
const testEncryption = {
  encrypt: async (plaintext: string) => `test-sealed:${Buffer.from(plaintext, "utf8").toString("base64")}`,
  decrypt: async (ciphertext: string) => Buffer.from(ciphertext.replace(/^test-sealed:/, ""), "base64").toString("utf8"),
};

/** curl's `--pinnedpubkey sha256//…` value: SHA-256 of the certificate's SubjectPublicKeyInfo, base64. */
function publicKeyPin(pem: string): string {
  const spki = new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(spki).digest("base64");
}

/** A pin that cannot match any real key (32 zero bytes). */
const WRONG_PIN = Buffer.alloc(32).toString("base64");

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

interface PeerChecks {
  pem: string;
  pin: string;
  key: string;
  baseUrl: string;
  host: string;
  port: number;
  model: string;
}

/** The script the peer runs. Every value is validated before it is placed in the script. */
function peerScript(kind: "full" | "trust" | "stopped", checks: PeerChecks, extraPem?: string, helper?: string): string {
  assert.match(checks.key, /^orvlet-lan-[0-9a-f]{64}$/u);
  assert.match(checks.pin, /^[A-Za-z0-9+/=]{44}$/u);
  assert.match(checks.host, /^\d{1,3}(\.\d{1,3}){3}$/u);
  assert.match(checks.baseUrl, /^https:\/\/\d{1,3}(\.\d{1,3}){3}:\d{4,5}\/v1$/u);
  for (const pem of [checks.pem, extraPem ?? ""]) assert.match(pem, /^(-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n?)?$/u);
  const chat = JSON.stringify({
    model: checks.model,
    messages: [{ role: "user", content: "Reply with exactly: ORVLET_LAN_PEER_ACCEPTED" }],
    max_tokens: 32,
    temperature: 0,
    stream: true,
    chat_template_kwargs: { enable_thinking: false },
  });
  const lines = [
    "set -u",
    "umask 077",
    `d=$(mktemp -d 2>/dev/null || mktemp -d -t orvletpeer)`,
    `trap 'rm -rf "$d"' EXIT INT TERM`,
    `cat > "$d/cert.pem" <<'ORVLET_PEM'`,
    checks.pem.trimEnd(),
    "ORVLET_PEM",
    ...(extraPem ? [`cat > "$d/old.pem" <<'ORVLET_PEM'`, extraPem.trimEnd(), "ORVLET_PEM"] : []),
    `printf '%s\\n' ${shellQuote(`Authorization: Bearer ${checks.key}`)} > "$d/auth"`,
    `printf '%s' ${shellQuote(chat)} > "$d/chat.json"`,
    `say() { printf 'ORVLET_PEER %s %s\\n' "$1" "$2"; }`,
    `U=${shellQuote(checks.baseUrl)}`,
    `say os "$(uname -sr | tr ' ' '_')"`,
    `say curl "$(curl --version | head -n 1 | cut -d' ' -f2)"`,
    `P="sha256//${checks.pin}"`,
  ];
  if (kind === "stopped") {
    lines.push(`curl -sS --connect-timeout 10 --max-time 20 --cacert "$d/cert.pem" -o /dev/null -H @"$d/auth" "$U/models" 2>/dev/null; say stopped "$?"`);
    return `${lines.join("\n")}\n`;
  }
  lines.push(
    `out=$(curl -sS --connect-timeout 10 --max-time 60 --cacert "$d/cert.pem" --pinnedpubkey "$P" -o "$d/models.json" -w '%{http_code}_%{ssl_verify_result}_%{local_ip}' -H @"$d/auth" "$U/models" 2>/dev/null); say models "$?_$out"`,
    `say models_body "$(tr -d '\\n ' < "$d/models.json" 2>/dev/null | head -c 2000)"`,
  );
  if (kind === "trust") {
    lines.push(`curl -sS --connect-timeout 10 --max-time 20 --cacert "$d/old.pem" -o /dev/null -H @"$d/auth" "$U/models" 2>/dev/null; say oldpem "$?"`);
    return `${lines.join("\n")}\n`;
  }
  lines.push(
    `if command -v openssl >/dev/null 2>&1; then`,
    `  say fingerprint "$(openssl x509 -in "$d/cert.pem" -noout -fingerprint -sha256 | sed 's/^.*=//')"`,
    `  say tls "$(T=; command -v timeout >/dev/null 2>&1 && T='timeout 20'; $T openssl s_client -connect ${checks.host}:${checks.port} -CAfile "$d/cert.pem" </dev/null 2>/dev/null | grep -E '^ *(Protocol|Verify return code)|^New, ' | sed 's/^ *//' | tr -s ' ' | tr ' ' '_' | tr '\\n' ';')"`,
    `fi`,
    `out=$(curl -sS --connect-timeout 10 --max-time 20 --cacert "$d/cert.pem" --pinnedpubkey "$P" -o /dev/null -w '%{http_code}' "$U/models" 2>/dev/null); say nokey "$?_$out"`,
    `curl -sS --connect-timeout 10 --max-time 20 -o /dev/null -H @"$d/auth" "$U/models" 2>/dev/null; say nopem "$?"`,
    `curl -sS --connect-timeout 10 --max-time 20 --cacert "$d/cert.pem" --pinnedpubkey "sha256//${WRONG_PIN}" -o /dev/null -H @"$d/auth" "$U/models" 2>/dev/null; say wrongpin "$?"`,
    `curl -sS --connect-timeout 10 --max-time 20 -o /dev/null -H @"$d/auth" "http://${checks.host}:${checks.port}/v1/models" 2>/dev/null; say plainhttp "$?"`,
    `echo ORVLET_PEER_BEGIN_CHAT`,
    `curl -sS --connect-timeout 10 -N --max-time 180 --cacert "$d/cert.pem" --pinnedpubkey "$P" -H @"$d/auth" -H 'Content-Type: application/json' -H 'Accept: text/event-stream' --data-binary @"$d/chat.json" "$U/chat/completions" 2>/dev/null; c=$?`,
    `echo; echo ORVLET_PEER_END_CHAT`,
    `say chat_exit "$c"`,
  );
  if (helper) {
    assert.ok(!helper.includes("ORVLET_HELPER"), "the helper never contains the heredoc delimiter");
    lines.push(
      `cat > "$d/check.sh" <<'ORVLET_HELPER'`,
      helper.trimEnd(),
      "ORVLET_HELPER",
      `printf '%s\n' ${shellQuote(checks.key)} > "$d/key"`,
      `sh "$d/check.sh" "$U" "$d/cert.pem" < "$d/key" > "$d/helper.out" 2>&1; h=$?`,
      `sed 's/^/ORVLET_PEER_HELPER /' "$d/helper.out"`,
      `say helper_exit "$h"`,
    );
  }
  return `${lines.join("\n")}\n`;
}

interface PeerResult {
  values: Map<string, string>;
  chat: string;
  exitCode: number | null;
  helper: string[];
}

function runPeer(script: string): Promise<PeerResult> {
  const [command, ...args] = peerShell!.split(/\s+/u);
  return new Promise((resolve, reject) => {
    const child = spawn(command!, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), PEER_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      const values = new Map<string, string>();
      const begin = stdout.indexOf("ORVLET_PEER_BEGIN_CHAT\n");
      const end = stdout.indexOf("ORVLET_PEER_END_CHAT");
      const chat = begin >= 0 && end > begin ? stdout.slice(begin + "ORVLET_PEER_BEGIN_CHAT\n".length, end) : "";
      const rest = begin >= 0 && end > begin ? stdout.slice(0, begin) + stdout.slice(end) : stdout;
      const helper: string[] = [];
      for (const line of rest.split("\n")) {
        if (line.startsWith("ORVLET_PEER_HELPER ")) {
          helper.push(line.slice("ORVLET_PEER_HELPER ".length));
          continue;
        }
        const match = /^ORVLET_PEER (\S+) ?(.*)$/u.exec(line);
        if (match) values.set(match[1]!, match[2]!);
      }
      if (values.size === 0) {
        reject(new Error(`the peer command produced no results (exit ${exitCode}); stderr: ${stderr.slice(0, 600)}`));
        return;
      }
      resolve({ values, chat, exitCode, helper });
    });
    child.stdin.end(script);
  });
}

/** Text of an OpenAI streamed chat (SSE), and whether it ended with [DONE]. */
function streamedText(sse: string): { text: string; done: boolean; events: number } {
  let text = "";
  let done = false;
  let events = 0;
  for (const line of sse.split(/\r?\n/u)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    events += 1;
    if (data === "[DONE]") {
      done = true;
      continue;
    }
    const content = (JSON.parse(data) as { choices?: Array<{ delta?: { content?: unknown } }> }).choices?.[0]?.delta?.content;
    if (typeof content === "string") text += content;
  }
  return { text, done, events };
}

function thisMacAddresses(): Set<string> {
  return new Set(
    Object.values(networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .map((entry) => entry.address),
  );
}

test(
  "a second machine reaches the real engine's HTTPS share with the exported certificate pinned",
  {
    skip:
      engineBinary && modelHome && lanAddress && peerShell
        ? false
        : "set ORVLET_ENGINE_TEST_BINARY, ORVLET_ENGINE_TEST_MODEL_HOME, ORVLET_ENGINE_LAN_TEST_ADDRESS and ORVLET_ENGINE_LAN_PEER_SHELL",
    timeout: 900_000,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orvlet-lan-https-peer-"));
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

    const before = await sharing.view();
    assert.ok(before.interfaces.some((entry) => entry.address === lanAddress), `${lanAddress} is one of this Mac's LAN or Tailscale addresses`);
    assert.equal(before.status.enabled, false, "nothing listens on the network before sharing is turned on");

    await supervisor.load(MODEL);
    const loaded = supervisor.state().status?.model?.id;
    assert.ok(loaded, "the engine loaded the model");
    assert.match(loaded, /^[^'"\\\s]+$/u);

    const preferred = 47_832 + Math.floor(Math.random() * 400);
    const started = orvletEngineLanViewSchema.parse(
      await sharing.start({ address: lanAddress!, port: preferred, advertise: false, advertiseOpenAI: false, https: true }),
    );
    assert.equal(started.status.enabled, true);
    assert.equal(started.status.scheme, "https");
    assert.deepEqual(started.status.advertised, [], "Bonjour stays off");
    const baseUrl = orvletEngineLanBaseUrl(started.status)!;
    assert.equal(baseUrl, `https://${lanAddress}:${started.status.port}/v1`);
    assert.ok(started.certificate, "Settings shows the certificate's public facts");

    const pem = await sharing.certificatePem();
    assert.doesNotMatch(pem, /PRIVATE KEY/u, "Export certificate never includes the key");
    const facts = describeCertificate(pem);
    assert.equal(facts.fingerprint, started.certificate!.fingerprint, "the exported PEM is the certificate Settings shows");
    assert.ok(facts.addresses.includes(lanAddress!), `the certificate names the share's address: ${facts.addresses.join(", ")}`);
    const key = await sharing.revealKey();
    const checks: PeerChecks = {
      pem,
      pin: publicKeyPin(pem),
      key,
      baseUrl,
      host: lanAddress!,
      port: started.status.port!,
      model: loaded,
    };

    const helperSource = await readFile(PEER_CHECK_SCRIPT, "utf8");
    const peer = await runPeer(peerScript("full", checks, undefined, helperSource));
    const get = (name: string) => peer.values.get(name) ?? "";
    const [modelsExit, modelsStatus, verifyResult, peerAddress] = get("models").split("_");
    assert.equal(
      modelsExit,
      "0",
      `curl over HTTPS with the PEM and pin succeeded: ${get("models")} (curl 28 is a connect timeout: check the firewall, client isolation and the Local Network privilege of the app responsible for the engine)`,
    );
    assert.equal(modelsStatus, "200");
    assert.equal(verifyResult, "0", "the peer verified the certificate chain and the share's IP address");
    assert.ok(peerAddress && /^\d{1,3}(\.\d{1,3}){3}$/u.test(peerAddress), `the peer reported its source address: ${get("models")}`);
    assert.ok(!thisMacAddresses().has(peerAddress), `the peer ${peerAddress} is not this Mac`);
    assert.ok(get("models_body").includes(`"id":"${loaded}"`), `/v1/models lists the loaded model: ${get("models_body").slice(0, 300)}`);
    if (peer.values.has("fingerprint")) {
      assert.equal(get("fingerprint"), facts.fingerprint, "the peer's openssl computes the fingerprint Settings shows");
      assert.match(get("tls"), /Verify_return_code:_0_\(ok\)/u, `openssl s_client verified: ${get("tls")}`);
      assert.match(get("tls"), /TLSv1\.[23]/u, `TLS 1.2 or later: ${get("tls")}`);
    }
    assert.equal(get("nokey"), "0_401", "no key is 401 over HTTPS");
    assert.equal(get("nopem"), "60", "without the exported certificate the peer cannot verify the share (curl 60)");
    assert.equal(get("wrongpin"), "90", "a wrong public-key pin is refused (curl 90)");
    assert.notEqual(get("plainhttp"), "0", "plain HTTP to the HTTPS port fails");
    assert.equal(get("chat_exit"), "0", "the streamed chat request completed");
    const stream = streamedText(peer.chat);
    assert.ok(stream.done && stream.events > 1, `the chat streamed and ended with [DONE] (${stream.events} events)`);
    assert.ok(stream.text.trim().length > 0, "the shared model answered the peer over HTTPS");

    // The owner's second-device helper, run unchanged on the peer.
    const helperText = peer.helper.join("\n");
    assert.equal(get("helper_exit"), "0", `the second-device helper passed on the peer:\n${helperText}`);
    assert.ok(helperText.includes(`Certificate SHA-256 fingerprint: ${facts.fingerprint}`), "the helper shows the fingerprint Settings shows");
    assert.ok(helperText.includes(`share: ${peerAddress}`), "the helper reports the peer's own address");
    assert.doesNotMatch(helperText, /orvlet-lan-[0-9a-f]{64}/u, "the helper never prints the key");

    const during = orvletEngineLanViewSchema.parse(await sharing.view());
    const client = during.status.clients.find((entry) => entry.address === peerAddress);
    assert.ok(client, `the client list names the peer's address ${peerAddress}: ${JSON.stringify(during.status.clients)}`);
    assert.ok(client.requests >= 4 && client.refused >= 2, JSON.stringify(client));

    // Regenerate certificate: a running HTTPS share restarts with the new one; the old PEM no
    // longer verifies on the peer and the new export does.
    const regenerated = orvletEngineLanViewSchema.parse(await sharing.regenerateCertificate());
    assert.equal(regenerated.status.enabled, true);
    assert.equal(regenerated.status.scheme, "https");
    const newPem = await sharing.certificatePem();
    assert.notEqual(describeCertificate(newPem).fingerprint, facts.fingerprint, "a new fingerprint");
    const newBaseUrl = orvletEngineLanBaseUrl(regenerated.status)!;
    const trust = await runPeer(
      peerScript("trust", { ...checks, pem: newPem, pin: publicKeyPin(newPem), baseUrl: newBaseUrl, port: regenerated.status.port! }, pem),
    );
    assert.match(trust.values.get("models") ?? "", /^0_200_0_/u, `the new export verifies: ${trust.values.get("models")}`);
    assert.equal(trust.values.get("oldpem"), "60", "the old export no longer verifies (curl 60)");

    const stopped = await sharing.stop();
    assert.equal(stopped.status.enabled, false);
    const after = await runPeer(peerScript("stopped", { ...checks, pem: newPem, pin: publicKeyPin(newPem), baseUrl: newBaseUrl, port: regenerated.status.port! }));
    assert.equal(after.values.get("stopped"), "7", "after Stop sharing the peer's connection is refused (curl 7)");

    if (evidencePath) {
      await writeFile(
        evidencePath,
        `${JSON.stringify(
          {
            observedAt: new Date().toISOString(),
            engineBinary,
            model: loaded,
            share: { address: lanAddress, port: started.status.port, scheme: started.status.scheme, advertised: started.status.advertised },
            certificate: { fingerprint: facts.fingerprint, addresses: facts.addresses, regeneratedFingerprint: describeCertificate(newPem).fingerprint },
            peer: {
              os: get("os"),
              curl: get("curl"),
              sourceAddress: peerAddress,
              openssl: { fingerprint: peer.values.get("fingerprint") ?? null, tls: peer.values.get("tls") ?? null },
              results: {
                models: `exit ${modelsExit}, HTTP ${modelsStatus}, ssl_verify_result ${verifyResult}`,
                noKey: get("nokey"),
                noPemCurlExit: get("nopem"),
                wrongPinCurlExit: get("wrongpin"),
                plainHttpToHttpsPortCurlExit: get("plainhttp"),
                chat: { events: stream.events, done: stream.done, text: stream.text.trim().slice(0, 200) },
                afterRegenerate: { newPem: trust.values.get("models"), oldPemCurlExit: trust.values.get("oldpem") },
                afterStopCurlExit: after.values.get("stopped"),
              },
            },
            secondDeviceHelper: { exit: get("helper_exit"), output: helperText.split("\n") },
            clientListEntry: client,
          },
          null,
          2,
        )}\n`,
      );
    }
  },
);
