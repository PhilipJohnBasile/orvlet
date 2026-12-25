// Row 3173: the generated launchd / systemd text, service.env parsing and the named status problems.
import assert from "node:assert/strict";
import test from "node:test";
import { buildLaunchdPlist, buildSystemdUnit, parseServiceEnv, serviceProblem } from "../src/serve/service-unit.ts";

const options = {
  label: "com.orvlet.serve",
  file: "/usr/local/bin/orvlet",
  prefixArgs: [] as string[],
  serveArgs: ["--port", "4747", "--workspace", "/Users/me/My Project & Co"],
  logPath: "/Users/me/.orvlet/cli/service.log",
  home: "/Users/me",
  path: "/usr/bin:/bin",
};

test("launchd plist runs `service run` with escaped arguments, keeps the service alive and logs to one file", () => {
  const plist = buildLaunchdPlist(options);
  assert.match(plist, /<key>Label<\/key><string>com\.orvlet\.serve<\/string>/u);
  assert.match(plist, /<string>service<\/string>\s*<string>run<\/string>\s*<string>--port<\/string>/u);
  assert.match(plist, /My Project &amp; Co/u);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/u);
  assert.match(plist, /<key>StandardOutPath<\/key><string>\/Users\/me\/\.orvlet\/cli\/service\.log<\/string>/u);
  assert.doesNotMatch(plist, /0\.0\.0\.0|--host/u, "never asks for a non-loopback address");
});

test("systemd unit quotes arguments with spaces", () => {
  const unit = buildSystemdUnit(options);
  assert.match(unit, /ExecStart="\/usr\/local\/bin\/orvlet" "service" "run" "--port" "4747" "--workspace" "\/Users\/me\/My Project & Co"/u);
  assert.match(unit, /WantedBy=default\.target/u);
});

test("service.env: values load, comments are skipped, PATH and HOME are protected", () => {
  const { values, rejected } = parseServiceEnv(
    ["# comment", "", "ORVLET_FOO=bar", 'QUOTED="a b"', "export EXPORTED=1", "PATH=/evil", "home=/evil", "not a line"].join("\n"),
  );
  assert.deepEqual(values, { ORVLET_FOO: "bar", QUOTED: "a b", EXPORTED: "1" });
  assert.deepEqual(rejected, ["PATH", "home", "not a line"]);
});

test("status names the problem", () => {
  assert.equal(serviceProblem({ installed: false, running: false, changedSinceStart: false }), null);
  assert.equal(serviceProblem({ installed: true, running: true, changedSinceStart: false }), null);
  assert.equal(serviceProblem({ installed: true, running: false, changedSinceStart: false }), "service-stopped");
  assert.equal(serviceProblem({ installed: true, running: true, changedSinceStart: true }), "restart-pending");
  assert.equal(serviceProblem({ installed: true, running: true, changedSinceStart: false, lingerOff: true }), "linger-disabled");
});

 test("systemd keeps percent and dollar bytes literal and rejects directive injection", () => {
  const unit = buildSystemdUnit({ ...options, file: "/opt/%h/orvlet", serveArgs: ["--workspace", "/tmp/$HOME/%u"] });
  assert.match(unit, /\/opt\/%%h\/orvlet/u);
  assert.match(unit, /\/tmp\/\$\$HOME\/%%u/u);
  assert.throws(() => buildSystemdUnit({ ...options, home: "/tmp/home\nExecStart=/bad" }), /control/u);
});

test("service.env cannot redirect profile and storage homes", () => {
  const keys = ["USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "ORVLET_DATA_BASE_DIR", "ORVLET_STORAGE_DIR", "ORVLET_DESKTOP_HOME_DIR", "ORVLET_SESSION_DB_PATH"];
  const parsed = parseServiceEnv(keys.map(key => `${key}=/other`).join("\n"));
  assert.deepEqual(parsed.values, {});
  assert.deepEqual(parsed.rejected, keys);
});

test("units retain the executable's required Node-mode environment", () => {
  const invocationEnv = { ELECTRON_RUN_AS_NODE: "1" };
  assert.match(buildLaunchdPlist({ ...options, invocationEnv }), /<key>ELECTRON_RUN_AS_NODE<\/key><string>1<\/string>/u);
  assert.match(buildSystemdUnit({ ...options, invocationEnv }), /Environment="ELECTRON_RUN_AS_NODE=1"/u);
  assert.throws(() => buildLaunchdPlist({ ...options, serveArgs: ["a\nb"] }), /control/u);
});

// Production argument admission runs before any unit or listener is created.
import { parseLocalHostServiceArgs } from "../src/serve/service-options.ts";
test("service binding is loopback by default and requires exact explicit LAN opt-in", () => {
  assert.equal(parseLocalHostServiceArgs([], "/fixture").address, "127.0.0.1");
  assert.throws(() => parseLocalHostServiceArgs(["--max-runs", "4"], "/fixture"), /Reinstall/);
  for (const argv of [["--host", "192.168.1.2"], ["--host", "0.0.0.0", "--lan"], ["--host", "8.8.8.8", "--lan"], ["--lan"]]) {
    assert.throws(() => parseLocalHostServiceArgs(argv, "/fixture"));
  }
  assert.equal(parseLocalHostServiceArgs(["--host", "192.168.1.2", "--lan"], "/fixture").address, "192.168.1.2");
  assert.equal(parseLocalHostServiceArgs(["--host", "100.64.0.2", "--lan"], "/fixture").address, "100.64.0.2");
});
