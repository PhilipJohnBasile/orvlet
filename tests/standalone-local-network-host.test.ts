import assert from "node:assert/strict";
import { test } from "node:test";
import { isLocalNetworkHost } from "../packages/provider/src/config/local-network-host.js";

test("local network hosts: loopback, private, CGNAT, link-local, ULA and mDNS names match", () => {
  for (const host of [
    "localhost",
    "LOCALHOST",
    "ollama.localhost",
    "127.0.0.1",
    "127.255.1.2",
    "[::1]",
    "::1",
    "10.0.0.1",
    "10.255.255.255",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.0.10",
    "100.64.0.1",
    "100.127.255.255",
    "169.254.10.20",
    "[fe80::1]",
    "[febf::abcd]",
    "[fc00::1]",
    "[fd12:3456:789a::1]",
    "[::ffff:192.168.1.5]",
    "studio.local",
    "mac-mini.local.",
  ])
    assert.equal(isLocalNetworkHost(host), true, host);
});

test("public names, public addresses and look-alikes do not match", () => {
  for (const host of [
    "",
    "api.openai.com",
    "localhost.example.com",
    "example.localhost.com",
    "local",
    ".local",
    "notlocal",
    "172.32.0.1",
    "172.15.255.255",
    "192.169.0.1",
    "100.63.255.255",
    "100.128.0.1",
    "169.255.0.1",
    "11.0.0.1",
    "8.8.8.8",
    "0.0.0.0",
    "256.1.1.1",
    "10.0.0",
    "[2001:4860:4860::8888]",
    "[fec0::1]",
    "[::ffff:8.8.8.8]",
    "[::]",
  ])
    assert.equal(isLocalNetworkHost(host), false, host);
});
