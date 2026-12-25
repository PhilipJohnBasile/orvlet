// Preload (node --require <this file>) for blocked-network acceptance runs: appends every network
// attempt this Node process (and its worker threads, which inherit --require) makes to the JSON-lines
// file named by ORVLET_TEST_NETWORK_AUDIT_FILE: socket connects (TCP, TLS, HTTP and fetch all end in
// net.Socket#connect) and DNS lookups. The run's verdict counts the attempts outside loopback.
"use strict";
const fs = require("node:fs");
const net = require("node:net");
const dns = require("node:dns");

const file = process.env.ORVLET_TEST_NETWORK_AUDIT_FILE;
const denyNonLoopback = process.env.ORVLET_TEST_DENY_NON_LOOPBACK === "1";
const isLoopback = (host) => {
  const value = String(host ?? "localhost").trim().toLowerCase();
  return value === "127.0.0.1" || value === "::1" || value === "localhost" || value === "::ffff:127.0.0.1";
};
if (file) {
  const record = (kind, detail) => {
    try {
      fs.appendFileSync(file, `${JSON.stringify({ pid: process.pid, kind, ...detail })}\n`);
    } catch {
      // The audit never changes the program's behavior.
    }
  };
  const originalConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function connect(...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    let targetHost = "localhost";
    let isPath = false;
    if (first && typeof first === "object") {
      isPath = Boolean(first.path);
      targetHost = String(first.host ?? "localhost");
      record("connect", first.path ? { path: String(first.path) } : { host: targetHost, port: Number(first.port) });
    } else if (typeof first === "number" || (typeof first === "string" && /^\d+$/u.test(first))) {
      targetHost = typeof args[1] === "string" ? args[1] : "localhost";
      record("connect", { host: targetHost, port: Number(first) });
    } else if (typeof first === "string") {
      isPath = true;
      record("connect", { path: first });
    }
    if (denyNonLoopback && !isPath && !isLoopback(targetHost)) {
      const error = Object.assign(new Error(`Blocked non-loopback connect to ${targetHost}`), { code: "EACCES" });
      process.nextTick(() => this.destroy(error));
      return this;
    }
    return originalConnect.apply(this, args);
  };
  const originalLookup = dns.lookup;
  dns.lookup = function lookup(hostname, ...rest) {
    record("dns", { host: String(hostname) });
    return originalLookup.call(this, hostname, ...rest);
  };
  const originalPromisesLookup = dns.promises.lookup;
  dns.promises.lookup = function lookup(hostname, ...rest) {
    record("dns", { host: String(hostname) });
    return originalPromisesLookup.call(this, hostname, ...rest);
  };
}
