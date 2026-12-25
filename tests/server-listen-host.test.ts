import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_SERVER_LISTEN_HOST,
  formatExposedListenHostWarning,
  isLoopbackListenHost,
  resolveServerListenHost,
} from "../packages/server/src/listenHost.js";

test("server listen host: defaults to loopback when nothing is configured", () => {
  assert.equal(DEFAULT_SERVER_LISTEN_HOST, "127.0.0.1");
  assert.deepEqual(resolveServerListenHost({}), { host: "127.0.0.1", exposed: false });
  assert.deepEqual(resolveServerListenHost({ ORVLET_SERVER_HOST: "  ", HOST: "" }), {
    host: "127.0.0.1",
    exposed: false,
  });
});

test("server listen host: every interface or a LAN address is an explicit, exposed opt-in", () => {
  assert.deepEqual(resolveServerListenHost({ ORVLET_SERVER_HOST: "0.0.0.0" }), {
    host: "0.0.0.0",
    exposed: true,
  });
  assert.deepEqual(resolveServerListenHost({ ORVLET_SERVER_HOST: "::" }), {
    host: "::",
    exposed: true,
  });
  assert.deepEqual(resolveServerListenHost({ HOST: "192.168.1.20" }), {
    host: "192.168.1.20",
    exposed: true,
  });
});

test("server listen host: ORVLET_SERVER_HOST wins over HOST, an explicit option wins over both", () => {
  assert.equal(
    resolveServerListenHost({ ORVLET_SERVER_HOST: "::1", HOST: "0.0.0.0" }).host,
    "::1",
  );
  assert.equal(resolveServerListenHost({ HOST: "0.0.0.0" }, " localhost ").host, "localhost");
});

test("server listen host: loopback classification", () => {
  for (const host of ["127.0.0.1", "127.8.9.10", "localhost", "LOCALHOST", "::1", "[::1]", "::ffff:127.0.0.1"]) {
    assert.equal(isLoopbackListenHost(host), true, host);
  }
  for (const host of ["0.0.0.0", "::", "10.0.0.2", "fe80::1", "my-mac.local", "128.0.0.1"]) {
    assert.equal(isLoopbackListenHost(host), false, host);
  }
});

test("server listen host: the exposure warning is English and names the token state", () => {
  const open = formatExposedListenHostWarning("0.0.0.0", false);
  assert.match(open, /every network interface/);
  assert.match(open, /ORVLET_SERVER_AUTH_TOKEN is not set/);
  assert.match(open, /ORVLET_SERVER_HOST=127\.0\.0\.1/);
  assert.match(formatExposedListenHostWarning("10.0.0.2", true), /the address 10\.0\.0\.2.*token is required/);
});
