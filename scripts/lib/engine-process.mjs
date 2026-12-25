// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Starts one Orvlet Engine process over its stdio control channel and talks to its loopback API
// (specs/orvlet-engine-control.md). Used by scripts/logit-noise-floor.mjs; no product code imports it.

import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";

function lineReader(onLine) {
  let tail = "";
  return (chunk) => {
    tail += chunk;
    for (;;) {
      const end = tail.indexOf("\n");
      if (end < 0) return;
      const line = tail.slice(0, end);
      tail = tail.slice(end + 1);
      if (line) onLine(line);
    }
  };
}

/**
 * Start the engine with the given library folders and wait for its ready message.
 * Returns {endpoint, token, command, post, stop, logs}.
 */
export async function startEngine({ binary, libraryFolders, stateDirectory, idleUnloadSeconds = 0, readyTimeoutMs = 60_000, metricsFile, sandbox }) {
  const token = randomBytes(32).toString("hex");
  const pending = new Map();
  const logs = [];
  let endpoint = null;
  let ready = null;
  let settled = false;
  const child = spawn(sandbox ? "/usr/bin/sandbox-exec" : binary, sandbox ? ["-p", sandbox, binary] : [], {
    stdio: ["pipe", "pipe", "pipe"],
    ...(sandbox ? { env: { PATH: "/usr/bin:/bin", HOME: stateDirectory, TMPDIR: stateDirectory, HF_HUB_OFFLINE: "1" } } : {}),
  });
  const fail = (error) => {
    settled = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
    ready?.reject(error);
  };
  const readyPromise = new Promise((resolve, reject) => {
    ready = { resolve, reject };
  });
  child.stdout.on(
    "data",
    lineReader((line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        logs.push(`non-JSON stdout: ${line}`);
        return;
      }
      if (message.type === "ready") {
        endpoint = `http://127.0.0.1:${message.port}`;
        ready.resolve(message);
        return;
      }
      if (message.type === "response") {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.ok) entry.resolve(message.result);
        else entry.reject(new Error(message.error?.message ?? JSON.stringify(message.error)));
      }
    }),
  );
  child.stderr.on("data", (chunk) => {
    const text = String(chunk);
    for (const line of text.split("\n")) if (line.trim()) logs.push(line.trim());
    if (logs.length > 2000) logs.splice(0, logs.length - 2000);
  });
  child.once("error", (error) => fail(error));
  child.once("exit", (code, signal) => {
    const error = new Error(`engine exited ${code ?? signal}`);
    fail(error);
    if (!settled) settled = true;
  });
  child.stdin.write(JSON.stringify({ type: "hello", protocol: 1, token, options: {
    home: "/nonexistent",
    stateDirectory,
    idleUnloadSeconds,
    promptReuse: false,
    libraryFolders,
    ...(metricsFile ? { metricsFile } : {}),
  } }) + "\n");
  const timer = setTimeout(() => fail(new Error("engine ready timed out")), readyTimeoutMs);
  try {
    await readyPromise;
  } catch (error) {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
      child.kill("SIGKILL");
      await exited;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
  const command = (method, params = {}, timeoutMs = 180_000) =>
    new Promise((resolve, reject) => {
      const id = randomUUID();
      const entry = { resolve, reject, timer: setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs) };
      pending.set(id, entry);
      child.stdin.write(JSON.stringify({ type: "request", id, method, params }) + "\n");
    });
  const post = async (path, body, timeoutMs = 180_000) => {
    const response = await fetch(endpoint + path, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const value = await response.json();
    if (!response.ok) throw new Error(`${path} returned ${response.status}: ${JSON.stringify(value.error ?? value)}`);
    return value;
  };
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
    child.stdin.end();
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5_000);
    await exited;
    clearTimeout(timeout);
    settled = true;
  };
  return { endpoint, token, command, post, stop, logs };
}
