// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row #3404 (T3 Code v0.1.14): NetBird mesh VPN remote pairing detection and non-secret login-shell CLI config forwarding.
import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyRemoteAddress,
  isNetBirdInterfaceName,
  listRemoteControlInterfaces,
  resolveRemoteControlListenAddress,
} from "../src/remote-control/remoteControlNetwork.js";
import { buildRuntimeProcessEnvPatch } from "../src/runtime-tools/runtimeCommandEnv.js";

test("row 3404 clause 1: detects and ranks NetBird mesh VPN interfaces alongside LAN and Tailscale", () => {
  assert.equal(isNetBirdInterfaceName("wt0"), true);
  assert.equal(isNetBirdInterfaceName("netbird0"), true);
  assert.equal(isNetBirdInterfaceName("nb-mesh"), true);
  assert.equal(isNetBirdInterfaceName("utun4"), false);
  assert.equal(isNetBirdInterfaceName("en0"), false);

  assert.equal(classifyRemoteAddress("100.88.12.4", "wt0"), "netbird");
  assert.equal(classifyRemoteAddress("100.88.12.4", "utun4"), "tailscale");
  assert.equal(classifyRemoteAddress("fd12:3456:789a::1", "netbird0"), "netbird");
  assert.equal(classifyRemoteAddress("fd7a:115c:a1e0::1", "netbird0"), "tailscale");
  assert.equal(classifyRemoteAddress("8.8.8.8", "wt0"), "public");

  const listed = listRemoteControlInterfaces({
    en0: [{ address: "192.168.1.42", family: "IPv4", internal: false }],
    utun4: [{ address: "100.90.1.2", family: "IPv4", internal: false }],
    wt0: [{ address: "100.88.12.4", family: "IPv4", internal: false }],
    netbird0: [{ address: "fd12:3456:789a::1", family: "IPv6", internal: false }],
    lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
  });

  assert.deepEqual(
    listed.map((o) => `${o.kind}:${o.address}:${o.interfaceName}`),
    [
      "lan:192.168.1.42:en0",
      "tailscale:100.90.1.2:utun4",
      "netbird:100.88.12.4:wt0",
      "netbird:fd12:3456:789a::1:netbird0",
      "loopback:127.0.0.1:lo0",
    ],
  );

  const resolved = resolveRemoteControlListenAddress("100.88.12.4", listed);
  assert.deepEqual(resolved, { ok: true, address: "100.88.12.4", kind: "netbird" });

  const rejectedPublic = resolveRemoteControlListenAddress("1.1.1.1", listed);
  assert.equal(rejectedPublic.ok, false);
  if (!rejectedPublic.ok) {
    assert.match(rejectedPublic.error, /NetBird/i);
  }
});

test("row 3404 clause 5: forwards non-secret login-shell CLI config dirs while refusing secret keys and NODE_OPTIONS", () => {
  const patch = buildRuntimeProcessEnvPatch(
    { PATH: "/usr/bin:/bin" },
    {
      PATH: "/opt/homebrew/bin:/usr/bin:/bin",
      CLAUDE_CONFIG_DIR: "/Users/dev/.config/claude",
      CODEX_HOME: "/Users/dev/.codex",
      OPENCODE_CONFIG_DIR: "/Users/dev/.config/opencode",
      GH_CONFIG_DIR: "/Users/dev/.config/gh",
      DOCKER_CONFIG: "/Users/dev/.docker",
      AWS_CONFIG_FILE: "/Users/dev/.aws/config",
      GIT_CONFIG_GLOBAL: "/Users/dev/.gitconfig",
      OPENAI_API_KEY: "sk-must-not-be-forwarded",
      GH_TOKEN: "ghp_must_not_be_forwarded",
      NODE_OPTIONS: "--require /tmp/evil.js",
    },
  );

  assert.equal(patch.CLAUDE_CONFIG_DIR, "/Users/dev/.config/claude");
  assert.equal(patch.CODEX_HOME, "/Users/dev/.codex");
  assert.equal(patch.OPENCODE_CONFIG_DIR, "/Users/dev/.config/opencode");
  assert.equal(patch.GH_CONFIG_DIR, "/Users/dev/.config/gh");
  assert.equal(patch.DOCKER_CONFIG, "/Users/dev/.docker");
  assert.equal(patch.AWS_CONFIG_FILE, "/Users/dev/.aws/config");
  assert.equal(patch.GIT_CONFIG_GLOBAL, "/Users/dev/.gitconfig");
  assert.equal(patch.OPENAI_API_KEY, undefined);
  assert.equal(patch.GH_TOKEN, undefined);
  assert.equal(patch.NODE_OPTIONS, undefined);
});
