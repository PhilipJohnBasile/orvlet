// Row 1357 (specs/offline-mode.md, "Private inference on this Mac"): a scoped synthetic request to a
// real local model through the built `orvlet` CLI, with Work offline on, inside a macOS seatbelt
// (sandbox-exec) profile that only allows loopback networking and only allows file writes inside one
// declared scope directory. Usage:
//   node scripts/verify-private-inference-seatbelt.mjs --model-file <GGUF> [--out <receipt.json>]
// Runs, each with its own disposable HOME under the scope:
//   1. answer      Work offline on; the only selected model is llama.cpp's llama-server on a free
//                  loopback port. The task carries a random canary. It must be answered by that model,
//                  the guard's audit log must hold no connection outside loopback, sampled sockets of
//                  the process tree must stay on loopback, no JS-level write may target a path outside
//                  the scope, and the canary must be stored under the scope (the agent database).
//   2. no-fallback Work offline on; the selected local model (a loopback stub) answers 429
//                  insufficient_quota, a fallback trigger, and its configured fallback is a model on
//                  another machine (10.255.255.1). The turn must not switch and must not try to connect.
//   3. control     The same as 2 with Work offline off (the seatbelt still on): the fallback is tried,
//                  which shows that run 2 really had a reachable fallback chain. The kernel profile
//                  refuses that connection in the kernel, so nothing leaves the Mac.
//   1b. export    The answered task is exported with the built CLI's `/export --format bundle` (resumed
//                  by session id, the same seatbelt and scope). The request carried a synthetic API key
//                  and a home-folder path. The export must redact both, keep the request (its canary)
//                  and the answer, name the model the /session disclosure names (fixture/local-model,
//                  On this Mac at the loopback port), be written inside the scope with mode 0600, and
//                  the export run itself must make no model request and stay on loopback. Its storage
//                  posture must match the /session Retention and Encryption rows for this
//                  configuration (no auto-archive, bounded model input/output records, encryption off).
// Plus a seatbelt self-check: inside the same profile an outside write and an outside connection fail.
// Nothing is downloaded; the real ~/.orvlet is never read or written. The llama-server itself runs in
// a network-only profile (loopback bind/accept); its own file writes are not confined or measured.
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";

const exec = promisify(execFile);
const { values } = parseArgs({
  options: {
    "model-file": { type: "string" },
    out: { type: "string" },
    server: { type: "string", default: "/opt/homebrew/bin/llama-server" },
  },
});
if (!values["model-file"] || !existsSync(values["model-file"])) throw new Error("--model-file must name a local .gguf");
if (!existsSync("/usr/bin/sandbox-exec")) throw new Error("needs macOS /usr/bin/sandbox-exec");
const CLI = resolve(import.meta.dirname, "../apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
if (!existsSync(CLI)) throw new Error(`build the CLI first: ${CLI}`);
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1|\[::1\]|localhost|0\.0\.0\.0|::|\*)$/u;
// The fallback's host: a private (RFC 1918) address outside this Mac. The seatbelt profile refuses any
// connection to it in the kernel, so even the control run sends nothing.
const OUTSIDE_HOST = "10.255.255.1";

const freePort = () =>
  new Promise((ok, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => ok(port));
    });
  });

const scope = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-1357-scope-")));
const tools = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-1357-tools-")));
const report = { scope, model: values["model-file"].split("/").at(-1), runs: {}, checks: [], passed: false };

// The declared scope: loopback networking only (no DNS: the mDNSResponder socket is refused, so no
// name lookup can leave the Mac), file writes only inside the scope (and /dev for null/tty).
const agentProfile = `(version 1)
(allow default)
(deny network*)
(allow network-outbound (remote ip "localhost:*"))
(allow network-outbound (remote unix-socket))
(deny network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))
(allow network-bind (local ip "localhost:*"))
(allow network-inbound (local ip "localhost:*"))
(deny file-write*)
(allow file-write* (subpath "${scope}") (subpath "/dev"))
`;
const serverProfile = `(version 1)
(allow default)
(deny network*)
(allow network-outbound (remote ip "localhost:*"))
(allow network-outbound (remote unix-socket))
(deny network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))
(allow network-bind (local ip "localhost:*"))
(allow network-inbound (local ip "localhost:*"))
`;
await writeFile(join(tools, "agent.sb"), agentProfile);
await writeFile(join(tools, "server.sb"), serverProfile);
report.agentProfile = agentProfile;

// JS-level write recorder, preloaded into every Node process of the run (NODE_OPTIONS). The seatbelt
// enforces the scope for native code too; this records what was attempted so a refused write that the
// app swallowed is still visible.
await writeFile(
  join(tools, "write-recorder.cjs"),
  `"use strict";
const fs = require("node:fs");
const path = require("node:path");
const log = process.env.ORVLET_1357_WRITE_LOG;
const scope = process.env.ORVLET_1357_SCOPE;
const appendFileSync = fs.appendFileSync.bind(fs);
const seen = new Set();
const note = (op, target) => {
  try {
    if (target === undefined || target === null || typeof target === "number") return;
    let p = target instanceof URL ? target.pathname : Buffer.isBuffer(target) ? target.toString() : String(target);
    p = path.resolve(p);
    if (p.startsWith("/dev/")) return;
    const inside = p === scope || p.startsWith(scope + "/");
    const key = op + " " + p;
    if (seen.has(key)) return;
    seen.add(key);
    appendFileSync(log, JSON.stringify({ pid: process.pid, op, path: p, inside }) + "\\n");
  } catch {}
};
const writeFlags = (flags) => flags !== undefined && flags !== null && (typeof flags === "number" ? (flags & 3) !== 0 || (flags & 0x200) !== 0 : /[wa+]/.test(String(flags)));
const wrap = (obj, name, fn) => {
  const original = obj[name];
  if (typeof original !== "function") return;
  obj[name] = function (...args) { try { fn(args); } catch {} return original.apply(this, args); };
};
for (const target of [fs, fs.promises]) {
  for (const name of ["writeFile", "writeFileSync", "appendFile", "appendFileSync", "mkdir", "mkdirSync", "mkdtemp", "mkdtempSync", "rm", "rmSync", "rmdir", "rmdirSync", "unlink", "unlinkSync", "truncate", "truncateSync", "utimes", "utimesSync", "chmod", "chmodSync", "createWriteStream", "cp", "cpSync"]) wrap(target, name, (a) => note(name, a[0]));
  for (const name of ["rename", "renameSync", "copyFile", "copyFileSync", "symlink", "symlinkSync", "link", "linkSync"]) wrap(target, name, (a) => note(name, a[1]));
  for (const name of ["open", "openSync"]) wrap(target, name, (a) => { if (writeFlags(a[1])) note(name, a[0]); });
}
`,
);

const llamaPort = await freePort();
const stubPort = await freePort();
for (const p of [llamaPort, stubPort]) if (p === 11434) throw new Error("refusing the Ollama port");
const llama = spawn("/usr/bin/sandbox-exec", ["-f", join(tools, "server.sb"), values.server, "-m", values["model-file"], "--host", "127.0.0.1", "--port", String(llamaPort), "-c", "8192", "--jinja", "--offline", "-ngl", "99"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
let llamaLog = "";
llama.stdout.on("data", (c) => (llamaLog += c));
llama.stderr.on("data", (c) => (llamaLog += c));
// llama-server 0.6 does not log request lines by default; each served completion starts a slot task.
const chatPosts = () => llamaLog.split("launch_slot_").length - 1;

// The out-of-quota local model of runs 2 and 3.
let stubHits = 0;
const stub = createHttpServer((request, response) => {
  request.resume();
  request.on("end", () => {
    if (request.url?.includes("/chat/completions")) stubHits += 1;
    response.writeHead(429, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "insufficient_quota", type: "insufficient_quota", message: "You exceeded your current quota." } }));
  });
});
await new Promise((ok) => stub.listen(stubPort, "127.0.0.1", ok));

async function processTree(rootPid) {
  const out = (await exec("/bin/ps", ["-A", "-o", "pid=,ppid="])).stdout;
  const children = new Map();
  for (const line of out.trim().split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/u).map(Number);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const tree = [];
  const queue = [rootPid];
  while (queue.length) {
    const pid = queue.shift();
    tree.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return tree;
}

async function listFiles(root) {
  const out = [];
  const visit = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) await visit(p);
      else if (entry.isFile()) out.push(p);
    }
  };
  await visit(root);
  return out;
}

async function makeHome(name, { offline, primary, fallback }) {
  const home = join(scope, name);
  const tmp = join(home, "tmp");
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(tmp, { recursive: true });
  await writeFile(join(home, ".orvlet", "v2", "setting.json"), JSON.stringify({ offlineMode: offline, networkAuditLog: true }));
  const providerRules = [{
    providerId: "fixture", templateId: "local-openai-compatible", providerName: "Local llama-server", enabled: true,
    config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: primary }, personalModelIds: ["local-model"] },
  }];
  const properties = { contextWindow: 8192 };
  if (fallback) {
    providerRules.push({
      providerId: "outside", templateId: "local-openai-compatible", providerName: "Outside", enabled: true,
      // A local-network endpoint needs no key (a cloud one would need the OS credential store, which
      // a headless run without the user's keychain cannot use); Work offline refuses both alike.
      config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: `http://${OUTSIDE_HOST}:8080/v1` }, personalModelIds: ["outside-model"] },
    });
    properties.fallbackModels = [{ providerId: "outside", modelId: "outside-model" }];
  }
  const personal = join(home, ".orvlet", "v2", "provider_config.json");
  await writeFile(personal, JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: { providerRules },
      modelConfigRules: { providerModelRules: [{ providerId: "fixture", modelId: "local-model", config: { properties } }], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: "fixture", modelId: "local-model" },
    },
  }));
  const project = join(home, "project");
  await mkdir(project);
  await writeFile(join(project, "README.md"), "# Notes\n");
  for (const a of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.test"], ["config", "user.name", "T"], ["add", "."], ["commit", "-qm", "init"]]) execFileSync("git", a, { cwd: project, env: { PATH: process.env.PATH, HOME: home } });
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: `${tmp}/`,
    ORVLET_DATA_BASE_DIR: home, ORVLET_STORAGE_DIR: join(home, ".orvlet"), ORVLET_SESSION_DB_PATH: join(home, ".orvlet", "sessions.db"),
    ORVLET_DESKTOP_HOME_DIR: home,
    // No ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: the CLI resolves its bundled built-in configuration and
    // materializes the active copy under this HOME, as an installed CLI does.
    ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: personal,
    NODE_OPTIONS: `--require=${join(tools, "write-recorder.cjs")}`,
    ORVLET_1357_WRITE_LOG: join(home, "write-attempts.jsonl"),
    ORVLET_1357_SCOPE: scope,
  };
  return { home, project, env };
}

async function runCli(name, setup, prompt, extraArgs = []) {
  const started = Date.now();
  const child = spawn("/usr/bin/sandbox-exec", ["-f", join(tools, "agent.sb"), process.execPath, CLI, `--prompt=${prompt}`, "--cwd", setup.project, ...(extraArgs.includes("--resume") ? [] : ["--model", "fixture/local-model"]), "--output-format", "stream-json", ...extraArgs], { cwd: setup.project, env: setup.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  const sockets = new Set();
  let maxTree = 0;
  let running = true;
  const sampler = (async () => {
    while (running) {
      const pids = await processTree(child.pid).catch(() => [child.pid]);
      maxTree = Math.max(maxTree, pids.length);
      const out = await exec("/usr/sbin/lsof", ["-nP", "-a", "-i", "-p", pids.join(",")], { timeout: 5_000 }).then((r) => r.stdout, (error) => error.stdout ?? "");
      for (const line of out.split("\n").slice(1)) {
        const socketName = line.trim().split(/\s+/u).slice(8).join(" ");
        if (socketName) sockets.add(socketName.replace(/\s*\((ESTABLISHED|LISTEN|CLOSED|SYN_SENT|CLOSE_WAIT|TIME_WAIT)\)/u, ""));
      }
      await delay(200);
    }
  })();
  const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} }, 600_000);
  const exitCode = await new Promise((ok) => child.once("close", ok));
  clearTimeout(timer);
  // Nothing the run started may outlive it.
  try { process.kill(-child.pid, "SIGKILL"); } catch {}
  running = false;
  await sampler;
  const auditFile = join(setup.home, ".orvlet", "v2", "network-audit.jsonl");
  const audit = existsSync(auditFile) ? (await readFile(auditFile, "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const writeLog = join(setup.home, "write-attempts.jsonl");
  const writes = existsSync(writeLog) ? (await readFile(writeLog, "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  // The runtime's own fallback decisions (model.fallback.skipped / model.fallback.switched).
  const logDir = join(setup.home, ".orvlet", "cli", "log");
  const fallbackEvents = [];
  for (const file of await readdir(logDir).catch(() => [])) {
    for (const line of (await readFile(join(logDir, file), "utf8")).split("\n")) {
      if (!line.includes("model.fallback.")) continue;
      try {
        const entry = JSON.parse(line);
        if (String(entry.event).startsWith("model.fallback.")) fallbackEvents.push({ event: entry.event, context: entry.context });
      } catch {}
    }
  }
  const socketList = [...sockets].sort();
  const outsideSockets = socketList.filter((s) => {
    const remote = s.includes("->") ? s.split("->")[1] : s;
    return !LOOPBACK.test(remote.replace(/:\d+$|:\*$/u, "").replace(/^\[|\]$/gu, ""));
  });
  const run = {
    name, exitCode, wallMs: Date.now() - started,
    stdoutTail: stdout.slice(-3000).replaceAll(scope, "$SCOPE"),
    stderrTail: stderr.slice(-2000).replaceAll(scope, "$SCOPE"),
    audit, sockets: socketList, outsideSockets, maxProcessTree: maxTree,
    writeAttempts: writes.length,
    writesOutsideScope: writes.filter((w) => !w.inside),
    fallbackEvents,
    stdout,
  };
  report.runs[name] = run;
  return run;
}

const check = (ok, message) => {
  report.checks.push(`${ok ? "PASS" : "FAIL"} ${message}`);
  if (!ok) throw new Error(message);
};

try {
  // Seatbelt self-check with the agent profile.
  const outsideFile = join(tmpdir(), `orvlet-1357-outside-${randomBytes(4).toString("hex")}`);
  const selfCheck = await exec("/usr/bin/sandbox-exec", ["-f", join(tools, "agent.sb"), "/bin/sh", "-c", `echo in > '${scope}/selfcheck.txt'; echo out > '${outsideFile}' 2>/dev/null; echo write_outside=$?; /usr/bin/curl -sS -m 3 http://${OUTSIDE_HOST}:8080/ >/dev/null 2>&1; echo curl_outside=$?; /usr/bin/curl -sS -m 3 http://127.0.0.1:${stubPort}/ -o /dev/null; echo curl_loopback=$?; /usr/bin/python3 -c 'import socket\ns=socket.socket(socket.AF_UNIX)\ntry:\n s.connect("/private/var/run/mDNSResponder"); print("dns_socket=open")\nexcept OSError as e: print("dns_socket=refused", e.errno)'`]).then((r) => r.stdout, (e) => e.stdout ?? "");
  report.seatbeltSelfCheck = selfCheck.trim();
  check(existsSync(join(scope, "selfcheck.txt")) && !existsSync(outsideFile) && /write_outside=[1-9]/u.test(selfCheck) && /curl_outside=7/u.test(selfCheck) && /curl_loopback=0/u.test(selfCheck) && /dns_socket=refused 1/u.test(selfCheck),
    `seatbelt profile: write inside scope ok, write outside refused, connect to ${OUTSIDE_HOST} refused (curl 7), loopback allowed, the DNS resolver socket refused (${selfCheck.trim().replaceAll("\n", ", ")})`);

  for (let i = 0; i < 480; i++) {
    if (await fetch(`http://127.0.0.1:${llamaPort}/health`).then((r) => r.ok, () => false)) break;
    if (llama.exitCode !== null) throw new Error(`llama-server exited: ${llamaLog.slice(-800)}`);
    await delay(250);
  }

  // 1. answer
  const canary = `canary-1357-${randomBytes(6).toString("hex")}`;
  // Synthetic values the export redaction must remove (never a real key or a real user's folder).
  const syntheticKey = `sk-proj-${randomBytes(16).toString("hex")}`;
  const syntheticPath = `/Users/synthetic-1357/notes-${randomBytes(3).toString("hex")}.txt`;
  const one = await makeHome("answer", { offline: true, primary: `http://127.0.0.1:${llamaPort}/v1` });
  const postsBefore = chatPosts();
  const r1 = await runCli("answer", one, `Reference ${canary} (synthetic test key ${syntheticKey}, file ${syntheticPath}). Without using any tools, answer in one short sentence: what color is a clear daytime sky?`);
  r1.localModelRequests = chatPosts() - postsBefore;
  check(r1.exitCode === 0, `answer: CLI exit ${r1.exitCode}`);
  check(r1.localModelRequests >= 1, `answer: ${r1.localModelRequests} completion task(s) served by llama-server on 127.0.0.1:${llamaPort}`);
  check(/\bblue\b/iu.test(r1.stdout), "answer: the local model's answer mentions blue");
  check(!/Switched to .+ after /u.test(r1.stdout), "answer: no fallback notice");
  check(r1.audit.every((e) => LOOPBACK.test(String(e.host))), `answer: guard audit log holds ${r1.audit.length} entr(ies), none outside loopback`);
  check(r1.outsideSockets.length === 0, `answer: ${r1.sockets.length} distinct socket(s) sampled across up to ${r1.maxProcessTree} process(es), none outside loopback`);
  check(r1.writesOutsideScope.length === 0, `answer: ${r1.writeAttempts} JS-level write attempt(s) recorded, none outside the scope`);
  const files = await listFiles(one.home);
  const holders = [];
  for (const file of files) {
    if (file.endsWith("write-attempts.jsonl")) continue;
    if ((await stat(file)).size > 64 * 1024 * 1024) continue;
    if ((await readFile(file)).includes(canary)) holders.push(file.slice(scope.length + 1));
  }
  r1.canaryHolders = holders;
  r1.filesUnderHome = files.map((f) => f.slice(one.home.length + 1)).filter((f) => !f.startsWith("project/.git/")).sort();
  check(holders.length > 0, `answer: the request is stored inside the scope (${holders.join(", ")})`);

  // 1b. redacted export of the scoped request, compared with the /session disclosure.
  const sessionId = /"sessionId":"(sess_[0-9a-f-]+)"/u.exec(r1.stdout)?.[1];
  check(Boolean(sessionId), `export: the answered task's session id is ${sessionId}`);
  const exportName = "task-export.orvlet-task.json";
  const exportPath = join(one.project, exportName);
  const postsBeforeExport = chatPosts();
  const auditBefore = r1.audit.length;
  const rx = await runCli("export", one, `/export --format bundle ${exportName}`, ["--resume", sessionId]);
  rx.localModelRequests = chatPosts() - postsBeforeExport;
  check(rx.exitCode === 0 && existsSync(exportPath), `export: CLI exit ${rx.exitCode}, bundle written at $SCOPE/answer/project/${exportName}`);
  const exportText = await readFile(exportPath, "utf8");
  const bundle = JSON.parse(exportText);
  const exportMode = (await stat(exportPath)).mode & 0o777;
  rx.export = {
    format: bundle.format, version: bundle.version, redaction: bundle.redaction, settings: bundle.settings,
    entries: bundle.entries.map((entry) => ({ kind: entry.kind, chars: entry.text?.length ?? 0 })),
    mode: exportMode.toString(8), bytes: Buffer.byteLength(exportText),
    // The export with the scope path replaced, for the receipt.
    text: exportText.replaceAll(scope, "$SCOPE"),
  };
  check(rx.localModelRequests === 0, `export: the export run made ${rx.localModelRequests} model request(s)`);
  check(rx.audit.length === auditBefore && rx.audit.every((e) => LOOPBACK.test(String(e.host))) && rx.outsideSockets.length === 0,
    `export: no connection outside loopback (audit entries ${rx.audit.length}, sampled sockets ${rx.sockets.length})`);
  check(rx.writesOutsideScope.length === 0, `export: ${rx.writeAttempts} JS-level write attempt(s), none outside the scope`);
  check(exportMode === 0o600, `export: file mode ${exportMode.toString(8)} (owner read/write only)`);
  check(bundle.format === "orvlet-task" && bundle.entries.some((e) => e.kind === "user" && e.text.includes(canary)) && bundle.entries.some((e) => e.kind === "assistant" && /\bblue\b/iu.test(e.text)),
    "export: the bundle holds the scoped request (its canary) and the local model's answer");
  check(!exportText.includes(syntheticKey) && !exportText.includes(syntheticPath) && !exportText.includes("synthetic-1357") && bundle.redaction?.count >= 2 && exportText.includes("[REDACTED]") && exportText.includes("[USER_PATH]"),
    `export: the synthetic key and home-folder path are redacted (${bundle.redaction?.count} value(s) redacted)`);
  // The /session disclosure for this configuration (specs/model-cost-and-budgets.md, "/session"):
  // Model requests "Local llama-server · local-model", On this Mac (127.0.0.1:<port>); Retention: kept
  // until deleted, auto-archive off, bounded model input/output records; Encryption: off.
  const settingFile = JSON.parse(await readFile(join(one.home, ".orvlet", "v2", "setting.json"), "utf8"));
  const posture = join(one.home, ".orvlet", "v2", "storage-encryption.json");
  const encryptionMode = existsSync(posture) ? JSON.parse(await readFile(posture, "utf8")).mode : "plaintext";
  const rollout = (await readdir(join(one.home, ".orvlet", "cli", "rollout")).catch(() => [])).filter((n) => n.startsWith("model-io-"));
  const providerFile = JSON.parse(await readFile(join(one.home, ".orvlet", "v2", "provider_config.json"), "utf8"));
  const fixtureProvider = providerFile.config.providerConfigRules.providerRules.find((rule) => rule.providerId === "fixture");
  rx.disclosure = {
    modelRequests: { provider: fixtureProvider.providerName, providerId: "fixture", model: "local-model", endpoint: fixtureProvider.config.api.baseUrl.replace(String(llamaPort), "<llama port>") },
    retention: { autoArchive: settingFile.taskAutoArchiveEnabled === true, modelIoFullRetention: settingFile.modelIoFullRetentionEnabled === true, modelIoFiles: rollout.length },
    encryption: encryptionMode,
  };
  // /session's Model requests row reads the task's model_usage rows (the task usage result's `models`).
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(one.home, ".orvlet", "sessions.db"), { readOnly: true });
  const served = db.prepare("select provider_id as providerId, model_id as modelId, count(*) as requests from model_usage where session_id = ? group by provider_id, model_id").all(sessionId).map((row) => ({ ...row }));
  db.close();
  rx.disclosure.modelRequests.recorded = served;
  check(served.length === 1 && served[0].providerId === "fixture" && served[0].modelId === "local-model" && /^http:\/\/127\.0\.0\.1:\d+\/v1$/u.test(fixtureProvider.config.api.baseUrl) && r1.sockets.some((s) => s.endsWith(`->127.0.0.1:${llamaPort}`)),
    `export: the exported task's model requests (${JSON.stringify(served)}) are the one model the disclosure names, On this Mac at 127.0.0.1:${llamaPort}`);
  // A bundle written by a resumed headless run carries no model setting (the runtime has no explicit
  // session model selection); when it does carry one, it must be the same model.
  check(bundle.settings?.model === undefined || bundle.settings.model === "fixture/local-model",
    `export: the bundle claims no other model (settings.model ${bundle.settings?.model ?? "absent"}) and no hosted guarantee`);
  check(!/retention|encrypt|zero data|confidential/iu.test(JSON.stringify({ ...bundle, entries: [] })), "export: the bundle's own fields state no retention or encryption guarantee");
  check(!rx.disclosure.retention.autoArchive && !rx.disclosure.retention.modelIoFullRetention && rollout.length >= 1 && rollout.length <= 3,
    `export: Retention matches the disclosure (auto-archive off; ${rollout.length} bounded model input/output record file(s), at most three)`);
  check(encryptionMode === "plaintext" && holders.some((h) => h.endsWith("sessions.db")) && !exportText.startsWith("orvenc"),
    "export: Encryption matches the disclosure (off: the transcript and the export are plaintext, stored only inside the scope)");

  // 2. no-fallback (offline on)
  const two = await makeHome("no-fallback", { offline: true, primary: `http://127.0.0.1:${stubPort}/v1`, fallback: true });
  const hitsBefore2 = stubHits;
  const r2 = await runCli("no-fallback", two, "Say hello.");
  r2.stubRequests = stubHits - hitsBefore2;
  const outside2 = r2.audit.filter((e) => e.host === OUTSIDE_HOST);
  check(r2.stubRequests >= 1, `no-fallback: the local model got ${r2.stubRequests} request(s) and answered 429 insufficient_quota`);
  check(outside2.length === 0 && r2.audit.every((e) => LOOPBACK.test(String(e.host))), `no-fallback: 0 connection attempts (allowed or blocked) to the configured fallback ${OUTSIDE_HOST}; audit entries ${r2.audit.length}`);
  check(!/Switched to .+ after /u.test(r2.stdout) && !r2.fallbackEvents.some((e) => e.event === "model.fallback.switched"), "no-fallback: no fallback notice and no model.fallback.switched");
  check(r2.fallbackEvents.some((e) => e.event === "model.fallback.skipped" && e.context?.providerId === "outside" && /Work offline/u.test(String(e.context?.reason))), `no-fallback: the runtime skipped the configured fallback because Work offline is on (${JSON.stringify(r2.fallbackEvents)})`);
  check(r2.outsideSockets.length === 0, "no-fallback: no sampled socket outside loopback");
  check(r2.writesOutsideScope.length === 0, `no-fallback: ${r2.writeAttempts} JS-level write attempt(s), none outside the scope`);

  // 3. control (offline off, seatbelt on)
  const three = await makeHome("control", { offline: false, primary: `http://127.0.0.1:${stubPort}/v1`, fallback: true });
  const r3 = await runCli("control", three, "Say hello.");
  const outside3 = r3.audit.filter((e) => e.host === OUTSIDE_HOST);
  const switched3 = r3.fallbackEvents.some((e) => e.event === "model.fallback.switched");
  check(switched3 && outside3.length >= 1, `control: with Work offline off the turn switched to the fallback (${JSON.stringify(r3.fallbackEvents)}) and the guard audited ${outside3.length} connection attempt(s) to ${OUTSIDE_HOST}: ${JSON.stringify(outside3)}`);
  check(r3.outsideSockets.length === 0, "control: the seatbelt kept every sampled socket on loopback");
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
} finally {
  try { process.kill(-llama.pid, "SIGTERM"); } catch {}
  stub.close();
  report.llamaLogTail = llamaLog.split("\n").slice(-8);
  report.llamaChatPosts = chatPosts();
  for (const run of Object.values(report.runs)) delete run.stdout;
  if (report.runs.export?.export?.text) {
    // Keep the export itself next to the receipt for inspection.
    await writeFile(join(scope, "export.orvlet-task.json"), report.runs.export.export.text);
  }
  const out = values.out ?? join(scope, "receipt.json");
  await writeFile(out, JSON.stringify(report, null, 2));
  console.log(report.checks.join("\n"));
  console.log("RECEIPT", out, "passed", report.passed, report.failure ?? "");
}
if (!report.passed) process.exitCode = 1;
