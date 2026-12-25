#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Offline rehearsal (row 2193, specs/acceptance-pipeline.md): run a command with the model
// hub, provider and proxy endpoints pointed at a verified-closed loopback port, so anything
// that reaches for the network fails loudly against 127.0.0.1:<port> — with the printed map
// naming which endpoint that was — while offline commands and genuine loopback services
// still pass. Usage:
//   node scripts/offline-rehearsal.mjs -- <command> [args...]

import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";

export const REHEARSAL_ENV = "ORVLET_OFFLINE_REHEARSAL";

/** The rehearsal endpoint map for a chosen closed loopback port. */
export function rehearsalEndpoints(port) {
  const base = `http://127.0.0.1:${port}`;
  return {
    HF_ENDPOINT: base,
    OPENAI_BASE_URL: `${base}/v1`,
    ANTHROPIC_BASE_URL: base,
    OLLAMA_HOST: `127.0.0.1:${port}`,
    HTTP_PROXY: base,
    HTTPS_PROXY: base,
    http_proxy: base,
    https_proxy: base,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  };
}

/** One line per endpoint, for the loud attribution printed before the command runs. */
export function formatEndpointMap(endpoints) {
  return Object.entries(endpoints)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}

function probeRefused(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(true));
    socket.setTimeout(1000, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

/** A loopback port verified closed: bind port 0, release it, confirm connection is refused. */
export async function findClosedLoopbackPort(attempts = 8) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const port = await new Promise((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const chosen = server.address().port;
        server.close(() => resolve(chosen));
      });
    });
    if (await probeRefused(port)) return port;
  }
  throw new Error("could not find a verified-closed loopback port");
}

async function main(argv) {
  const separator = argv.indexOf("--");
  const command = separator >= 0 ? argv.slice(separator + 1) : argv;
  if (command.length === 0) {
    console.error("offline-rehearsal: usage: node scripts/offline-rehearsal.mjs -- <command> [args...]");
    return 2;
  }

  let env = { ...process.env };
  if (process.env[REHEARSAL_ENV]) {
    console.error("offline-rehearsal: nested invocation; reusing the outer endpoint map");
  } else {
    let port;
    try {
      port = await findClosedLoopbackPort();
    } catch (error) {
      console.error(`offline-rehearsal: ${error.message}`);
      return 1;
    }
    const endpoints = rehearsalEndpoints(port);
    env = { ...env, ...endpoints, [REHEARSAL_ENV]: "1" };
    console.error(
      `offline-rehearsal: network endpoints point at closed loopback port ${port}:\n${formatEndpointMap(endpoints)}`,
    );
  }

  const [file, ...args] = command;
  const child = spawn(file, args, { stdio: "inherit", env });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      if (!child.killed) child.kill(signal);
    });
  }
  const result = await new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  if (result.error) {
    console.error(`offline-rehearsal: could not start ${file}: ${result.error.message}`);
    return 1;
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
    return 1;
  }
  return result.code ?? 1;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  process.exitCode = await main(process.argv.slice(2));
}
