#!/usr/bin/env node
// Stands in for the voice helper in real-path voice tests of the terminal CLI (specs/cli-voice.md):
// it runs the REAL built helper with `--allow-test-audio` (hermetic: never a microphone, a prompt or
// a download) and adds the next planned test audio file, and optionally a simulated microphone
// loss, to each `start`. Every other byte passes through unchanged, so the CLI talks to the real
// helper's protocol, capture pipeline and events.
//
// VOICE_PROXY_HELPER: the built helper (packages/desktop/resources/voice/orvlet-voice).
// VOICE_PROXY_PLAN: a JSON file, [{ "audioFile": "/abs.wav", "testDeviceLossAfterMs"?: 1500 }, ...];
//   the n-th `start` across helper processes uses the n-th entry (a counter file keeps the place).
// VOICE_PROXY_LOG: a file each request is appended to as one JSON line (method and params).
// VOICE_PROXY_REAL_PERMISSIONS=1: run the real helper WITHOUT `--allow-test-audio`, so `status`
//   reports this Mac's actual microphone and Speech Recognition authorization (a read that never
//   shows a prompt). Requests that could record or prompt (`start`, `requestPermission`,
//   `meetingStart`, `installLanguage`) are never forwarded: they are logged and refused here, so
//   the microphone is never opened even when access was granted.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const helper = process.env.VOICE_PROXY_HELPER;
const planPath = process.env.VOICE_PROXY_PLAN;
if (!helper || !planPath) {
  process.stderr.write("[voice-proxy] VOICE_PROXY_HELPER and VOICE_PROXY_PLAN are required\n");
  process.exit(2);
}
const realPermissions = process.env.VOICE_PROXY_REAL_PERMISSIONS === "1";
const neverForwarded = new Set(["start", "requestPermission", "meetingStart", "installLanguage"]);
const plan = JSON.parse(readFileSync(planPath, "utf8"));
const counterPath = `${planPath}.next`;
const log = (entry) => {
  if (process.env.VOICE_PROXY_LOG) appendFileSync(process.env.VOICE_PROXY_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
};

const nextPlanned = () => {
  let index = 0;
  try {
    index = Number(readFileSync(counterPath, "utf8")) || 0;
  } catch {
    index = 0;
  }
  writeFileSync(counterPath, String(index + 1));
  return { index, entry: plan[index] };
};

// A hard lifetime as well: no helper outlives a test run.
const child = spawn(helper, [...(realPermissions ? [] : ["--allow-test-audio"]), "--exit-after", "600"], {
  stdio: ["pipe", "inherit", "inherit"],
});
log({ started: child.pid, realPermissions });
child.stdin.on("error", () => undefined);
child.on("exit", (code, signal) => {
  log({ exited: code, signal });
  process.exit(code ?? 0);
});

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    child.stdin.write(`${line}\n`);
    return;
  }
  if (realPermissions && neverForwarded.has(request.method)) {
    log({ method: request.method, params: request.params, refusedByProxy: true });
    process.stdout.write(
      `${JSON.stringify({
        type: "response",
        id: request.id,
        ok: false,
        error: { code: "test_proxy_refused", message: "The test proxy never records or prompts." },
      })}\n`,
    );
    return;
  }
  if (request.method === "start") {
    const { index, entry } = nextPlanned();
    if (!entry) {
      log({ method: "start", refused: "no planned audio", index });
    } else {
      request.params = {
        ...request.params,
        audioFile: entry.audioFile,
        ...(entry.testDeviceLossAfterMs ? { testDeviceLossAfterMs: entry.testDeviceLossAfterMs } : {}),
      };
    }
    log({ method: "start", index, params: request.params });
  } else {
    log({ method: request.method, params: request.params });
  }
  child.stdin.write(`${JSON.stringify(request)}\n`);
});
lines.on("close", () => child.stdin.end());
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {
    child.kill("SIGKILL");
    process.exit(0);
  });
}
