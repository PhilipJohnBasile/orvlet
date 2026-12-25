// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// A VM peer for LAN sharing acceptance (specs/orvlet-engine-lan-sharing.md, "Verification"; ledger
// row 476): one-off containers on the VM's host network, reached through a Docker context whose
// daemon runs in that VM. Shared by tests/orvlet-engine-lan-sharing-peer-acceptance-vm.test.ts and the
// real-app fixture tests/fixtures/engine-lan-sharing-real-app.row476.mjs. Never pulls images; the LAN
// key travels only on a container's standard input or at the helper's hidden prompt.
import { execFile, spawn } from "node:child_process";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PeerInterfaceAddress } from "./lan-peer-vm-path.ts";

const HELPER = resolve(import.meta.dirname, "../../scripts/orvlet-engine-lan-sharing-peer-acceptance.mjs");
const PEER_TIMEOUT_MS = 240_000;
/** Terminal escape sequences in the pseudo-terminal transcript. */
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "gu");

export interface HelperRun {
  exitCode: number | null;
  transcript: string;
  fingerprintPrinted?: string;
  answered: string[];
}

export function thisMacIPv4(): Set<string> {
  return new Set(
    Object.values(networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .filter((entry) => entry.family === "IPv4")
      .map((entry) => entry.address),
  );
}

/** How a TCP connection from this Mac to the address and port ends: "connected", "timeout" or an error code. */
export function connectOutcome(host: string, port: number): Promise<string> {
  return new Promise((resolvePromise) => {
    const socket = createConnection({ host, port });
    socket.setTimeout(5000);
    socket.once("connect", () => {
      socket.destroy();
      resolvePromise("connected");
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolvePromise("timeout");
    });
    socket.once("error", (error: NodeJS.ErrnoException) => resolvePromise(error.code ?? error.message));
  });
}

/** A port near `near` that this Mac refuses on the address (nothing listens on it). */
export async function closedPort(host: string, near: number): Promise<number> {
  for (let candidate = near + 101; candidate < near + 200; candidate += 1) {
    if ((await connectOutcome(host, candidate)) === "ECONNREFUSED") return candidate;
  }
  throw new Error(`no closed control port near ${near} on ${host}`);
}

/** Docker-backed operations on the VM peer named by `dockerContext`, with `peerImage` already present in it. */
export function createVmPeer(dockerContext: string, peerImage = "node:22-bookworm-slim") {
  // The Docker contexts live in the caller's own Docker config; fixtures later point HOME at a
  // disposable home, so the config folder is fixed now.
  const env = { ...process.env, DOCKER_CONFIG: process.env.DOCKER_CONFIG || join(homedir(), ".docker") };
  function docker(args: readonly string[], timeout = 60_000): Promise<string> {
    return new Promise((resolvePromise, reject) => {
      execFile("docker", ["--context", dockerContext!, ...args], { timeout, maxBuffer: 4 * 1024 * 1024, env }, (error, stdout, stderr) => {
        if (error) reject(new Error(`docker ${args[0]} failed: ${String(stderr).slice(0, 400)}`));
        else resolvePromise(String(stdout));
      });
    });
  }

  /**
   * Runs a Node program in a one-off container on the VM's host network. The program and `args` are
   * arguments; `secret` (the key, when needed) travels on standard input only. Answers its JSON line.
   */
  async function inPeer(program: string, args: readonly string[] = [], secret = ""): Promise<Record<string, unknown>> {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(
        "docker",
        ["--context", dockerContext!, "run", "--rm", "-i", "--pull", "never", "--network", "host", peerImage, "node", "-e", program, ...args],
        { stdio: ["pipe", "pipe", "pipe"], env },
      );
      let out = "";
      let err = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
      child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) return reject(new Error(`peer program exited ${code}: ${err.slice(0, 400)}`));
        try {
          resolvePromise(JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>);
        } catch {
          reject(new Error(`peer program printed no JSON: ${out.slice(0, 400)}`));
        }
      });
      child.stdin.end(secret);
    });
  }

  /** The VM's own IPv4 addresses and route table, as its network stack reports them (container on the host network). */
  const PEER_NETWORK = `
  const os = require("node:os");
  const fs = require("node:fs");
  const interfaces = Object.entries(os.networkInterfaces()).flatMap(([iface, entries]) => (entries || []).filter((e) => e.family === "IPv4" && !e.internal).map((e) => ({ iface, address: e.address, netmask: e.netmask })));
  console.log(JSON.stringify({ interfaces, routes: fs.readFileSync("/proc/net/route", "utf8") }));`;

  async function peerNetwork(): Promise<{ interfaces: PeerInterfaceAddress[]; routeTable: string }> {
    const reported = await inPeer(PEER_NETWORK);
    return { interfaces: (reported.interfaces as PeerInterfaceAddress[]) ?? [], routeTable: String(reported.routes ?? "") };
  }

  /** Runs `ip route <verb> ...` in the VM's own network namespace (privileged container entering PID 1's namespaces). */
  async function vmRoute(verb: "replace" | "del", route: { destination: string; via: string; iface: string }): Promise<void> {
    await docker([
      "run", "--rm", "--pull", "never", "--privileged", "--pid", "host", "--network", "host", peerImage,
      "nsenter", "-t", "1", "-m", "-n", "--", "ip", "route", verb, route.destination, "via", route.via, "dev", route.iface,
    ]);
  }

  /** Refusals checked from the VM. Reads the key from standard input. */
  const PEER_REFUSALS = `
  const http = require("node:http");
  const https = require("node:https");
  const chunks = [];
  process.stdin.on("data", (c) => chunks.push(c));
  process.stdin.on("end", async () => {
    const key = Buffer.concat(chunks).toString("utf8").trim();
    const base = new URL(process.argv[1]);
    const ca = process.argv[2] ? Buffer.from(process.argv[2], "base64").toString("utf8") : undefined;
    const call = (path, { method = "GET", headers = {}, body, protocol } = {}) => new Promise((resolve) => {
      const url = new URL(path, base);
      if (protocol) url.protocol = protocol;
      const transport = url.protocol === "https:" ? https : http;
      const request = transport.request(url, { method, headers: { connection: "close", ...headers, ...(body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}) }, ...(ca && url.protocol === "https:" ? { ca } : {}), timeout: 20000 }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode));
      });
      request.on("timeout", () => request.destroy(new Error("timeout")));
      request.on("error", (error) => resolve("error:" + (error.code || error.message)));
      request.end(body);
    });
    const result = {
      noKey: await call("models"),
      wrongKey: await call("models", { headers: { authorization: "Bearer orvlet-lan-" + "0".repeat(64) } }),
      origin: await call("models", { headers: { authorization: "Bearer " + key, origin: "http://example.test" } }),
      health: await call("/health", { headers: { authorization: "Bearer " + key } }),
      unloaded: await call("chat/completions", { method: "POST", headers: { authorization: "Bearer " + key }, body: JSON.stringify({ model: "some-other/model", messages: [{ role: "user", content: "Hi" }], max_tokens: 4 }) }),
      plainToTls: base.protocol === "https:" ? await call("models", { protocol: "http:", headers: { authorization: "Bearer " + key } }) : null,
    };
    console.log(JSON.stringify(result));
  });
  `;

  /** Whether the VM's TCP connection to the address and port is refused. */
  const PEER_REFUSED = `
  const net = require("node:net");
  const socket = net.createConnection({ host: process.argv[1], port: Number(process.argv[2]) });
  socket.setTimeout(5000);
  socket.once("connect", () => { socket.destroy(); console.log(JSON.stringify({ refused: false, outcome: "connected" })); });
  socket.once("timeout", () => { socket.destroy(); console.log(JSON.stringify({ refused: false, outcome: "timeout" })); });
  socket.once("error", (error) => console.log(JSON.stringify({ refused: error.code === "ECONNREFUSED", outcome: error.code })));
  `;


  /**
   * Runs the unchanged helper in a container under a pseudo-terminal and answers its prompts. The
   * transcript never holds the key: it is typed only at the hidden prompt, which does not echo, and
   * any occurrence is redacted before the transcript leaves this function.
   */
  async function runHelper(options: {
    baseUrl: string;
    key: string;
    model: string;
    pem?: string;
    expectedFingerprint?: string;
  }): Promise<HelperRun> {
    const name = `orvlet-row476-peer-${process.pid}-${Date.now()}`;
    await docker(["create", "-i", "--pull", "never", "--network", "host", "--name", name, peerImage, "script", "-qec", "node /w/peer.mjs", "/dev/null"]);
    const staging = await mkdtemp(join(tmpdir(), "orvlet-row476-peer-"));
    try {
      await copyFile(HELPER, join(staging, "peer.mjs"));
      if (options.pem) await writeFile(join(staging, "cert.pem"), options.pem, { mode: 0o600 });
      await docker(["cp", `${staging}/.`, `${name}:/w`]);
      return await new Promise<HelperRun>((resolvePromise, reject) => {
        const child = spawn("docker", ["--context", dockerContext!, "start", "-ai", name], { stdio: ["pipe", "pipe", "pipe"], env });
        let transcript = "";
        const answered: string[] = [];
        let fingerprintPrinted: string | undefined;
        const fired = new Set<string>();
        const answer = (label: string, text: string, shown = text) => {
          fired.add(label);
          answered.push(`${label} -> ${shown}`);
          child.stdin.write(`${text}\r`);
        };
        const timer = setTimeout(() => child.kill("SIGKILL"), PEER_TIMEOUT_MS);
        const onOutput = (chunk: Buffer) => {
          transcript += chunk.toString("utf8");
          const plain = transcript.replace(ANSI_ESCAPE, "");
          if (!fired.has("url") && plain.includes("Base URL from the serving Mac")) answer("url", options.baseUrl);
          if (!fired.has("pem") && plain.includes("Path to the exported public certificate PEM")) answer("pem", "/w/cert.pem");
          const printed = /Certificate SHA-256: ([0-9A-F:]{95})/u.exec(plain)?.[1];
          if (printed) fingerprintPrinted = printed;
          if (!fired.has("match") && plain.includes("Type MATCH after checking")) {
            // The owner compares the printed fingerprint with the one Settings shows.
            if (printed && printed === options.expectedFingerprint) answer("match", "MATCH");
            else answer("match", "NO MATCH");
          }
          if (!fired.has("http") && plain.includes("Type SEND KEY OVER HTTP to continue")) answer("http", "SEND KEY OVER HTTP");
          if (!fired.has("key") && plain.includes("LAN key (input hidden)")) answer("key", options.key, "<the LAN key, typed at the hidden prompt>");
          if (!fired.has("model") && plain.includes("Model number to try")) {
            const listed = [...plain.matchAll(/^\s+(\d+)\. (.+?)\s*$/gmu)].map((match) => ({ index: match[1], id: match[2] }));
            const choice = listed.find((entry) => entry.id === options.model)?.index ?? "0";
            answer("model", choice);
          }
        };
        child.stdout.on("data", onOutput);
        child.stderr.on("data", onOutput);
        child.on("error", reject);
        child.on("close", (exitCode) => {
          clearTimeout(timer);
          const redacted = transcript.split(options.key).join("<redacted key>").replace(ANSI_ESCAPE, "").replace(/\r/gu, "");
          resolvePromise({ exitCode, transcript: redacted, fingerprintPrinted, answered });
        });
      });
    } finally {
      await docker(["rm", "-f", name]).catch(() => undefined);
      await rm(staging, { recursive: true, force: true });
    }
  }

  return { docker, inPeer, peerNetwork, vmRoute, runHelper, PEER_REFUSALS, PEER_REFUSED };
}
