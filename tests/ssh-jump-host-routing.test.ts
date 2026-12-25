// Jump-host text parsing and ProxyJump from an ssh_config file (specs/ssh-jump-host-routing.md).
// The config file lives in a scratch HOME; the real ~/.ssh is never read or written.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildSshRemoteHostKey, formatProxyJump, parseProxyJump } from "../packages/shared/src/index.ts";

test("ssh -J syntax: users, ports, IPv6 and errors", () => {
  assert.deepEqual(parseProxyJump("", "me"), { hops: [] });
  assert.deepEqual(parseProxyJump("none", "me"), { hops: [] });
  assert.deepEqual(parseProxyJump("ops@bastion.test:2200, inner.test", "me").hops, [
    { host: "bastion.test", port: 2200, username: "ops" },
    { host: "inner.test", username: "me" },
  ]);
  assert.deepEqual(parseProxyJump("ssh://u@[fd00::1]:22", "me").hops, [{ host: "fd00::1", port: 22, username: "u" }]);
  assert.match(parseProxyJump("bastion:notaport", "me").error ?? "", /invalid port/u);
  assert.match(parseProxyJump("bastion:70000", "me").error ?? "", /invalid port/u);
  assert.match(parseProxyJump("a,,b", "me").error ?? "", /empty jump host/u);
  assert.match(parseProxyJump("@bastion", "me").error ?? "", /empty user name/u);
  assert.match(parseProxyJump("bastion", "").error ?? "", /needs a user name/u);
  assert.match(parseProxyJump(Array.from({ length: 9 }, (_, i) => `h${i}`).join(","), "me").error ?? "", /At most 8/u);
  assert.equal(formatProxyJump(parseProxyJump("ops@bastion.test:2200,me@[fd00::1]", "me").hops), "ops@bastion.test:2200,me@[fd00::1]");
});

test("hops that name an alias take its host, port, user and key", () => {
  const parsed = parseProxyJump("jump", "me", (name) =>
    name === "jump" ? { host: "10.0.0.9", port: 2222, username: "ops", privateKeyPath: "~/.ssh/jump_key" } : undefined,
  );
  assert.deepEqual(parsed.hops, [{ host: "10.0.0.9", port: 2222, username: "ops", privateKeyPath: "~/.ssh/jump_key" }]);
});

test("a jump route is part of the window-level connection key; direct targets keep their key", () => {
  const direct = { kind: "ssh" as const, host: "h.test", username: "me" };
  assert.equal(buildSshRemoteHostKey(direct), JSON.stringify(["ssh:v1", "h.test", 22, "me", "agent", ""]));
  assert.notEqual(buildSshRemoteHostKey({ ...direct, jumpHosts: [{ host: "b.test", username: "ops" }] }), buildSshRemoteHostKey(direct));
});

test("ProxyJump is read from ~/.ssh/config aliases", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-ssh-config-"));
  const savedHome = process.env.HOME;
  try {
    await mkdir(join(home, ".ssh"));
    await writeFile(
      join(home, ".ssh", "config"),
      [
        "Host jump",
        "  HostName 10.0.0.9",
        "  User ops",
        "Host inner",
        "  HostName 10.0.1.5",
        "  User dev",
        "  ProxyJump jump",
        "Host direct",
        "  HostName 10.0.2.2",
        "  ProxyJump none",
        "",
      ].join("\n"),
    );
    process.env.HOME = home;
    const { listSSHConfigAliasesFromLocalConfig } = await import("../packages/services/src/system/sshConfigAlias.ts");
    const aliases = await listSSHConfigAliasesFromLocalConfig();
    const inner = aliases.find((alias) => alias.alias === "inner");
    assert.equal(inner?.proxyJump, "jump");
    assert.equal(aliases.find((alias) => alias.alias === "direct")?.proxyJump, undefined, "ProxyJump none means no jump");
    const jump = aliases.find((alias) => alias.alias === "jump");
    const route = parseProxyJump(inner!.proxyJump!, inner!.username ?? "", (name) =>
      name === jump?.alias ? { host: jump.host, username: jump.username } : undefined,
    );
    assert.deepEqual(route.hops, [{ host: "10.0.0.9", username: "ops" }]);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    await rm(home, { recursive: true, force: true });
  }
});
