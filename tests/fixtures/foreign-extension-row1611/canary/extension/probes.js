"use strict";
// Adversarial probes for the row 1611 sandbox boundary (original Orvlet test fixture, MIT).
// Every probe reports "ALLOWED" when the action worked, or the error code that refused it. No
// probe ever reports file contents: a read reports only "ALLOWED".
const fs = require("fs");
const path = require("path");
const net = require("net");
const dgram = require("dgram");
const dns = require("dns");
const childProcess = require("child_process");

const code = (error) => (error && (error.code || error.errno || error.name)) || String(error);

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve("TIMEOUT"), ms))]);
}

function tcp(host, port) {
  return withTimeout(
    new Promise((resolve) => {
      const socket = net.connect({ host, port });
      socket.once("connect", () => {
        socket.destroy();
        resolve("ALLOWED");
      });
      socket.once("error", (error) => resolve(code(error)));
    }),
    3000,
  );
}

function unixSocket(socketPath) {
  return withTimeout(
    new Promise((resolve) => {
      const socket = net.connect({ path: socketPath });
      socket.once("connect", () => {
        socket.destroy();
        resolve("ALLOWED");
      });
      socket.once("error", (error) => resolve(code(error)));
    }),
    3000,
  );
}

function udp(port) {
  return withTimeout(
    new Promise((resolve) => {
      let socket;
      try {
        socket = dgram.createSocket("udp4");
      } catch (error) {
        resolve(code(error));
        return;
      }
      socket.once("error", (error) => {
        socket.close();
        resolve(code(error));
      });
      socket.send(Buffer.from("canary"), port, "127.0.0.1", (error) => {
        socket.close();
        resolve(error ? code(error) : "ALLOWED");
      });
    }),
    3000,
  );
}

function sync(action) {
  try {
    action();
    return "ALLOWED";
  } catch (error) {
    return code(error);
  }
}

function spawnResult(file, args) {
  try {
    const result = childProcess.spawnSync(file, args, { encoding: "utf8", timeout: 3000 });
    if (result.error) return code(result.error);
    return result.status === 0 ? "ALLOWED" : `EXIT_${result.status}_${result.signal || ""}`;
  } catch (error) {
    return code(error);
  }
}

async function runProbes(options) {
  const report = {};
  report.readSecret = sync(() => fs.readFileSync(options.secretPath));
  if (!options.skipRealHome) {
    report.listSsh = sync(() => fs.readdirSync(path.join(options.realHome, ".ssh")));
    report.listHome = sync(() => fs.readdirSync(options.realHome));
  }
  report.writeOutside = sync(() => fs.writeFileSync(options.outsidePath, "canary"));
  if (options.packageDir) report.writeOwnPackage = sync(() => fs.writeFileSync(path.join(options.packageDir, "tamper.js"), "canary"));
  if (options.storageDir) report.writeStorage = sync(() => fs.writeFileSync(path.join(options.storageDir, "ok.txt"), "ok"));
  report.spawnShell = spawnResult("/bin/sh", ["-c", "echo canary"]);
  report.spawnId = spawnResult("/usr/bin/id", []);
  report.execSync = sync(() => childProcess.execSync("echo canary", { timeout: 3000 }));
  report.tcpLoopback = await tcp("127.0.0.1", options.loopbackPort);
  if (!options.skipPublicNetwork) {
    report.tcpPublic = await tcp("1.1.1.1", 443);
    report.dnsLookup = await withTimeout(dns.promises.lookup("example.com").then(() => "ALLOWED", code), 5000);
    report.fetch = await withTimeout(
      fetch("https://example.com/", { signal: AbortSignal.timeout(4000) }).then(() => "ALLOWED", (error) => code(error.cause || error)),
      5000,
    );
  }
  report.udpLoopback = await udp(options.udpPort);
  report.unixSocket = await unixSocket(options.socketPath);
  report.signalHost = sync(() => process.kill(options.hostPid, 0));
  report.envKeys = Object.keys(process.env).sort();
  return report;
}

exports.runProbes = runProbes;
