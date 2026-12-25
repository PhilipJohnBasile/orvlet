// OpenSSH known_hosts matching, Orvlet's store and the trust-on-first-use retry
// (specs/ssh-host-key-verification.md). Real files in a scratch folder; no network.
import assert from "node:assert/strict";
import { createHash, createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  formatSshHostKeyErrorMessage,
  isValidSshHostName,
  parseSshHostKeyError,
  stripSshHostKeyErrorMarker,
  type RemoteTarget,
} from "../packages/shared/src/index.ts";
import { knownHostsEntryMatches, readSshKeyType, sshKeyFingerprint, SshKnownHosts } from "../packages/shared/src/node.ts";
import { connectWithHostKeyConfirmation } from "../packages/ui/src/lib/sshHostKeyConfirmation.ts";

function ed25519Blob(): Buffer {
  const der = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
  const raw = der.subarray(der.length - 32);
  const name = Buffer.from("ssh-ed25519");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(name.length);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(raw.length);
  return Buffer.concat([header, name, size, raw]);
}

test("known_hosts host matching follows OpenSSH", () => {
  assert.equal(knownHostsEntryMatches("example.com", "Example.COM", 22), true);
  assert.equal(knownHostsEntryMatches("example.com", "example.com", 2222), false, "a non-default port needs [host]:port");
  assert.equal(knownHostsEntryMatches("[example.com]:2222", "example.com", 2222), true);
  assert.equal(knownHostsEntryMatches("*.corp.test,!bad.corp.test", "a.corp.test", 22), true);
  assert.equal(knownHostsEntryMatches("*.corp.test,!bad.corp.test", "bad.corp.test", 22), false);
  assert.equal(knownHostsEntryMatches("host?.test", "host1.test", 22), true);
  const salt = randomBytes(20);
  const hashed = `|1|${salt.toString("base64")}|${createHmac("sha1", salt).update("[10.0.0.5]:2200").digest("base64")}`;
  assert.equal(knownHostsEntryMatches(hashed, "10.0.0.5", 2200), true);
  assert.equal(knownHostsEntryMatches(hashed, "10.0.0.5", 22), false);
});

test("fingerprints and key types match OpenSSH's format", () => {
  const blob = ed25519Blob();
  assert.equal(readSshKeyType(blob), "ssh-ed25519");
  assert.equal(sshKeyFingerprint(blob), `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/u, "")}`);
});

test("verify: unknown, confirmed, known, changed, revoked; read-only files are never written", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-known-hosts-"));
  try {
    const store = join(dir, "orvlet", "ssh", "known_hosts");
    const userFile = join(dir, "user_known_hosts");
    const presented = ed25519Blob();
    const other = ed25519Blob();
    await writeFile(
      userFile,
      [
        "# comment",
        `@cert-authority *.test ssh-ed25519 ${other.toString("base64")}`,
        `pinned.test ssh-ed25519 ${other.toString("base64")}`,
        `@revoked revoked.test ssh-ed25519 ${presented.toString("base64")}`,
        `revoked.test ssh-ed25519 ${presented.toString("base64")}`,
        `good.test ssh-ed25519 ${presented.toString("base64")}`,
        "",
      ].join("\n"),
    );
    const before = await readFile(userFile, "utf8");
    const knownHosts = new SshKnownHosts({ orvletStorePath: store, readOnlyFiles: [{ source: "user", path: userFile }] });
    const fingerprint = sshKeyFingerprint(presented);

    assert.deepEqual(await knownHosts.verify("good.test", 22, presented), { status: "trusted", stored: false });
    const changed = await knownHosts.verify("pinned.test", 22, presented, [{ host: "pinned.test", port: 22, fingerprint }]);
    assert.equal(changed.status, "refused");
    assert.equal(changed.status === "refused" && changed.problem.kind, "changed", "a confirmation never overrides a changed key");
    assert.equal(changed.status === "refused" && changed.problem.conflict?.line, 3);
    const revoked = await knownHosts.verify("revoked.test", 22, presented);
    assert.equal(revoked.status === "refused" && revoked.problem.kind, "revoked");
    // A @cert-authority line never makes a host known.
    const unknown = await knownHosts.verify("new.test", 2222, presented);
    assert.equal(unknown.status === "refused" && unknown.problem.kind, "unknown");
    assert.equal(unknown.status === "refused" && unknown.problem.fingerprint, fingerprint);
    await assert.rejects(stat(store), "nothing stored without confirmation");

    const confirmed = await knownHosts.verify("new.test", 2222, presented, [{ host: "NEW.test", port: 2222, fingerprint }]);
    assert.deepEqual(confirmed, { status: "trusted", stored: true });
    assert.equal(await readFile(store, "utf8"), `[new.test]:2222 ssh-ed25519 ${presented.toString("base64")}\n`);
    assert.equal((await stat(store)).mode & 0o777, 0o600);
    assert.equal((await stat(join(dir, "orvlet", "ssh"))).mode & 0o777, 0o700);
    assert.deepEqual(await knownHosts.verify("new.test", 2222, presented), { status: "trusted", stored: false });
    assert.deepEqual(await knownHosts.preferredHostKeyAlgorithms("new.test", 2222), ["ssh-ed25519"]);

    assert.equal(await knownHosts.forget("new.test", 2222), 1);
    assert.equal(await readFile(store, "utf8"), "");
    assert.equal(await readFile(userFile, "utf8"), before, "the user's file is never written");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the error marker round-trips and is stripped for display", () => {
  const message = formatSshHostKeyErrorMessage({ kind: "unknown", host: "h.test", port: 22, keyType: "ssh-ed25519", fingerprint: "SHA256:abc" });
  const parsed = parseSshHostKeyError(`Error: ${message}`);
  assert.equal(parsed?.problem.fingerprint, "SHA256:abc");
  assert.doesNotMatch(stripSshHostKeyErrorMarker(message), /orvlet-ssh-host-key/u);
  assert.equal(parseSshHostKeyError(message.replace('"fingerprint":"SHA256:abc"', '"fingerprint":"not-a-fingerprint"')), null, "the marker is validated");
});

test("trust on first use: confirm retries with that exact fingerprint; cancel or a changed key stops", async () => {
  const target: RemoteTarget = { kind: "ssh", host: "h.test", port: 22, username: "me" };
  const unknown = formatSshHostKeyErrorMessage({ kind: "unknown", host: "h.test", port: 22, keyType: "ssh-ed25519", fingerprint: "SHA256:abc" });
  const attempts: RemoteTarget[] = [];
  const connected = await connectWithHostKeyConfirmation(
    target,
    async (attempt) => {
      attempts.push(attempt);
      return attempt.kind === "ssh" && attempt.confirmedHostKeys?.length ? { success: true, value: "session" } : { success: false, error: unknown };
    },
    async () => true,
  );
  assert.deepEqual(connected, { success: true, value: "session" });
  assert.deepEqual(attempts[1]?.kind === "ssh" && attempts[1].confirmedHostKeys, [{ host: "h.test", port: 22, fingerprint: "SHA256:abc" }]);

  const cancelled = await connectWithHostKeyConfirmation(target, async () => ({ success: false, error: unknown }), async () => false);
  assert.equal(cancelled.success, false);
  assert.match(cancelled.error ?? "", /was not trusted/u);

  const changedMessage = formatSshHostKeyErrorMessage({ kind: "changed", host: "h.test", port: 22, keyType: "ssh-ed25519", fingerprint: "SHA256:abc" });
  let prompted = false;
  const changed = await connectWithHostKeyConfirmation(target, async () => ({ success: false, error: changedMessage }), async () => (prompted = true));
  assert.equal(prompted, false, "a changed key never prompts");
  assert.equal(changed.error, changedMessage);
});

test("known_hosts edge cases from the independent review", async () => {
  // Ported from the P15 review probe (knownhosts-probe).
  const dir = await mkdtemp(join(tmpdir(), "orvlet-kh-edge-"));
  try {
    const userFile = join(dir, "user_known_hosts");
    const store = join(dir, "orvlet", "ssh", "known_hosts");
    const a = ed25519Blob();
    const b = ed25519Blob();
    const ca = ed25519Blob();
    const string = (value: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, value.length]), value]);
    const rsa = Buffer.concat([string(Buffer.from("ssh-rsa")), string(Buffer.from([1, 0, 1])), Buffer.from([0, 0, 1, 1]), randomBytes(257)]);
    const hashed = (name: string) => {
      const salt = randomBytes(20);
      return `|1|${salt.toString("base64")}|${createHmac("sha1", salt).update(name).digest("base64")}`;
    };
    await writeFile(
      userFile,
      [
        `${hashed("hashed.example")} ssh-ed25519 ${a.toString("base64")}`,
        `${hashed("[hashed.example]:2222")} ssh-ed25519 ${a.toString("base64")}`,
        `*.corp,!bad.corp ssh-ed25519 ${a.toString("base64")}`,
        `@cert-authority *.certs.example ssh-ed25519 ${ca.toString("base64")}`,
        `@revoked * ssh-ed25519 ${b.toString("base64")}`,
        `edtype.example ssh-ed25519 ${a.toString("base64")}`,
        `Mixed.Case.Example ssh-ed25519 ${a.toString("base64")}`,
        "",
      ].join("\n"),
    );
    const before = await readFile(userFile, "utf8");
    const kh = new SshKnownHosts({ orvletStorePath: store, readOnlyFiles: [{ source: "user", path: userFile }] });
    const verdict = async (host: string, port: number, blob: Buffer, confirmed: { host: string; port: number; fingerprint: string }[] = []) => {
      const result = await kh.verify(host, port, blob, confirmed);
      return result.status === "refused" ? result.problem.kind : result.stored ? "stored" : "trusted";
    };
    assert.equal(await verdict("hashed.example", 22, a), "trusted");
    assert.equal(await verdict("HASHED.example", 22, a), "trusted");
    assert.equal(await verdict("hashed.example", 2222, a), "trusted");
    assert.equal(await verdict("hashed.example", 2223, a), "unknown");
    assert.equal(await verdict("x.corp", 22, a), "trusted");
    assert.equal(await verdict("bad.corp", 22, a), "unknown");
    assert.equal(await verdict("h.certs.example", 22, a), "unknown", "a CA line never makes a host known");
    assert.equal(await verdict("new.example", 22, b), "revoked");
    assert.equal(await verdict("new.example", 22, b, [{ host: "new.example", port: 22, fingerprint: sshKeyFingerprint(b) }]), "revoked");
    assert.equal(await verdict("edtype.example", 22, rsa), "changed", "a new key type for a known host is refused");
    assert.equal(await verdict("mixed.case.example", 22, a), "trusted");
    assert.equal(await verdict("fresh.example", 22, a, [{ host: "fresh.example", port: 22, fingerprint: sshKeyFingerprint(b) }]), "unknown");
    assert.equal(await verdict("fresh.example", 22, a, [{ host: "fresh.example", port: 2200, fingerprint: sshKeyFingerprint(a) }]), "unknown");
    assert.equal(await verdict("fresh.example", 22, a, [{ host: "fresh.example", port: 22, fingerprint: sshKeyFingerprint(a) }]), "stored");
    const other = ed25519Blob();
    assert.equal(await verdict("fresh.example", 22, other, [{ host: "fresh.example", port: 22, fingerprint: sshKeyFingerprint(other) }]), "changed");
    assert.equal(await kh.forget("fresh.example", 22), 1);
    assert.equal(await kh.forget("edtype.example", 22), 0, "forget never touches read-only files");
    assert.equal(await readFile(userFile, "utf8"), before);

    // Host names that would act as known_hosts patterns are refused before anything is stored.
    for (const bad of ["a,b.example", "*.example", "h?st", "!x", "two words", "|1|x", "@revoked", "tab\there", "#comment"]) {
      await assert.rejects(kh.verify(bad, 22, a, [{ host: bad, port: 22, fingerprint: sshKeyFingerprint(a) }]), /Refused the host name/u, bad);
      await assert.rejects(kh.trust(bad, 22, "ssh-ed25519", a.toString("base64")), /Refused to store/u, bad);
    }
    assert.equal(isValidSshHostName("fe80::1"), true);
    assert.equal(isValidSshHostName("build-01.internal"), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
