// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// External-interface network observer for real-app acceptance runs (parity row 159,
// specs/custom-model-catalog.md): nettop on every non-loopback interface, with each open flow's
// effective PID, mDNSResponder's client log for DNS, three positive controls, the app's process
// tree, and the scripted loopback model the acceptance talks to.
import { execFile, execFileSync, spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Starts nettop before the app exists. nettop block-buffers its output into a pipe and loses the
 * buffer when stopped, so it runs on a pseudo-terminal under script(1), which writes and flushes
 * every line to the file (-F).
 */
export function startExternalNetworkObserver(output) {
  const path = join(output, "nettop-external.csv");
  const nettop = spawn("/usr/bin/script", ["-q", "-F", path, "/usr/bin/nettop", "-n", "-t", "external", "-L", "0", "-s", "1", "-j", "epid,euuid"], { stdio: "ignore" });
  const stop = () => {
    let children = [];
    try {
      children = execFileSync("/usr/bin/pgrep", ["-P", String(nettop.pid)], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number);
    } catch {
      // no child left
    }
    for (const target of [nettop.pid, ...children]) {
      try {
        process.kill(target, "SIGTERM");
      } catch {
        // already gone
      }
    }
  };
  return { path, stop };
}

/** Positive controls inside the observed window; resolves after they have run. */
export async function runObserverControls() {
  const controls = {};
  // The UDP control keeps its socket open for 3.5 s so its flow rows are sampled (nettop lists a
  // flow only while its socket is open at a sample).
  const udp = spawn(process.execPath, ["-e", "const s=require('node:dgram').createSocket('udp4');s.send(Buffer.from('orvlet-row159-observer-control'),9,'192.0.2.1',()=>{setTimeout(()=>s.close(),3500);});"], { stdio: "ignore" });
  controls.udpPid = udp.pid;
  const dns = spawn(process.execPath, ["-e", "require('node:dns').lookup('orvlet-row159-observer-control.invalid',()=>setTimeout(()=>{},1500));"], { stdio: "ignore" });
  controls.dnsPid = dns.pid;
  // A short-lived control: a TCP connect to TEST-NET-1 that never completes, from a process that
  // exits after 80 ms, well inside one nettop sampling interval.
  const tcp = spawn(process.execPath, ["-e", "const c=require('node:net').connect({host:'192.0.2.1',port:9});c.on('error',()=>{});setTimeout(()=>process.exit(0),80);"], { stdio: "ignore" });
  controls.shortTcpPid = tcp.pid;
  await sleep(5_000);
  return controls;
}

/** PIDs (with names) of every mDNSResponder client in the window, from the unified log. */
export async function readMdnsResponderClients(start, end, output) {
  const stamp = (date) => {
    const pad = (value) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  };
  const { stdout: dnsLog } = await run(
    "/usr/bin/log",
    ["show", "--start", stamp(new Date(start.getTime() - 1_000)), "--end", stamp(new Date(end.getTime() + 1_000)), "--style", "compact", "--predicate", 'process == "mDNSResponder" AND (eventMessage CONTAINS "PID[" OR eventMessage CONTAINS "client pid:")'],
    { maxBuffer: 256 * 1024 * 1024 },
  );
  await writeFile(join(output, "mdnsresponder-clients.log"), dnsLog);
  const clients = new Map();
  for (const line of dnsLog.split("\n")) {
    for (const match of line.matchAll(/(?:PID\[|client pid: )(\d+)/gu)) {
      clients.set(Number(match[1]), /\((\S+)\)/u.exec(line.slice(match.index))?.[1] ?? "");
    }
  }
  return clients;
}

/**
 * Parses nettop's CSV: every process with external traffic (closed flows keep their process's
 * summary row) and every flow row open at a sample with its owner and effective PID. A process's
 * own flow reports epid 0; a flow opened on behalf of another process (for example mDNSResponder's
 * queries) reports that process. euuid is recorded as reported (it names the responsible app).
 */
export function parseNettopExternal(text) {
  const processes = new Map();
  const flows = [];
  let epidColumn = -1;
  let euuidColumn = -1;
  let owner = null;
  for (const rawLine of text.split("\n")) {
    // script(1) prefixes the first line with terminal control bytes; every line ends with CR.
    // eslint-disable-next-line no-control-regex
    const line = rawLine.replace(/\r$/u, "").replace(/^[\u0000-\u001f]+/u, "");
    const columns = line.split(",");
    if (columns[0] === "time") {
      epidColumn = columns.indexOf("epid");
      euuidColumn = columns.indexOf("euuid");
      continue;
    }
    const name = columns[1] ?? "";
    if (/^(tcp|udp)[46]? /u.test(name)) {
      if (owner && epidColumn > 0) {
        const epid = Number(columns[epidColumn]);
        // epid 0 or empty means "not reported", not a delegation.
        flows.push({ owner: owner.pid, ownerName: owner.name, flow: name, epid: Number.isFinite(epid) && epid > 0 ? epid : null, euuid: columns[euuidColumn] || null });
      }
      continue;
    }
    const match = /^(.+)\.(\d+)$/u.exec(name);
    if (!match) continue;
    owner = { pid: Number(match[2]), name: match[1] };
    const previous = processes.get(owner.pid);
    processes.set(owner.pid, { name: match[1], rows: (previous?.rows ?? 0) + 1 });
  }
  return { processes, flows, hasEpidColumns: epidColumn > 0 && euuidColumn > 0 };
}

/**
 * Process-tree tracking: every PID ever seen under the root (set at launch), plus processes
 * reparented to launchd whose arguments contain `marker` (Chromium's crashpad handler), with each
 * PID's command and executable path on first sight.
 */
export function createProcessTreeSampler(marker) {
  const pids = new Map();
  const executables = new Map();
  let rootPid = null;
  function sample() {
    if (!rootPid) return;
    let rows;
    try {
      rows = execFileSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,command="], { encoding: "utf8" }).trim().split("\n");
    } catch {
      return;
    }
    const children = new Map();
    const commands = new Map();
    const reparented = [];
    for (const row of rows) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(row);
      if (!match) continue;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      commands.set(pid, match[3]);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(pid);
      if (ppid === 1 && match[3].includes(marker)) reparented.push(pid);
    }
    const queue = [rootPid, ...reparented];
    const visited = new Set();
    while (queue.length) {
      const pid = queue.shift();
      if (visited.has(pid) || !commands.has(pid)) continue;
      visited.add(pid);
      if (!pids.has(pid)) {
        pids.set(pid, commands.get(pid).split(" --")[0].slice(0, 200));
        try {
          const executable = execFileSync("/bin/ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).trim();
          if (executable) executables.set(pid, executable);
        } catch {
          // exited between samples
        }
      }
      queue.push(...(children.get(pid) ?? []));
    }
  }
  return {
    pids,
    executables,
    sample,
    setRoot(pid) {
      rootPid = pid;
      sample();
    },
  };
}

/**
 * A scripted OpenAI-compatible model on the record's endpoint, only when that endpoint is loopback.
 * It is a fixture standing in for the real server (for lmstudio: not LM Studio).
 */
export async function startScriptedLoopbackModel(endpoint, modelIds) {
  const requests = [];
  if (!endpoint || !["127.0.0.1", "localhost"].includes(endpoint.hostname)) return { server: null, requests };
  const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    requests.push({ method: request.method, url: request.url, model: body.model ?? null, stream: body.stream ?? null, authorization: request.headers.authorization ? "present" : "absent" });
    if (request.url?.endsWith("/chat/completions")) {
      const base = { id: "chatcmpl-row159", created: 1, model: body.model ?? "fixture" };
      if (body.stream) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`);
        response.end("data: [DONE]\n\n");
      } else {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage }));
      }
      return;
    }
    response.setHeader("content-type", "application/json");
    if (request.url?.endsWith("/models")) {
      response.end(JSON.stringify({ object: "list", data: modelIds.map((id) => ({ id, object: "model" })) }));
      return;
    }
    response.statusCode = 404;
    response.end("{}");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(Number(endpoint.port || 80), endpoint.hostname === "localhost" ? "127.0.0.1" : endpoint.hostname, resolve);
  });
  return { server, requests };
}
