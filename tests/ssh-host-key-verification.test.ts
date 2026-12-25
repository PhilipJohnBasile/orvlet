// Run with: ORVLET_TEST_SSHD=1 pnpm exec tsx --test tests/ssh-host-key-verification.test.ts
// Host key verification against a real unprivileged OpenSSH server (specs/ssh-host-key-verification.md):
// unknown keys are refused with their fingerprint until confirmed, a confirmed key is stored in
// Orvlet's store and reused, a user known_hosts file is honoured read-only, a rotated key is a hard
// refusal (even with a confirmation), and a revoked key is refused. The desktop's own remote path
// (createRemoteBackend + SSHBackend.detect) and the jump-host path are exercised.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { userInfo } from "node:os";
import test from "node:test";
import { parseSshHostKeyError, type RemoteTarget } from "../packages/shared/src/index.ts";
import { SshKnownHosts } from "../packages/shared/src/node.ts";
import { createRemoteBackend } from "../packages/server/src/remote/create-backend.ts";
import { openSshSession } from "../packages/server/src/remote/sshConnection.ts";
import { sshdAvailable, startTestSshd, withoutSshAgent, type TestSshd } from "./support/unprivilegedSshd.ts";

const enabled = process.env.ORVLET_TEST_SSHD === "1" && sshdAvailable;

function target(sshd: TestSshd, extra: Partial<Extract<RemoteTarget, { kind: "ssh" }>> = {}): RemoteTarget {
  return { kind: "ssh", host: "127.0.0.1", port: sshd.port, username: userInfo().username, privateKeyPath: sshd.clientKey, ...extra };
}

async function detectWith(sshd: TestSshd, knownHosts: SshKnownHosts, extra: Partial<Extract<RemoteTarget, { kind: "ssh" }>> = {}) {
  const backend = await createRemoteBackend(target(sshd, extra), { hostKeys: { knownHosts } });
  try {
    return await backend.detect();
  } finally {
    backend.dispose();
  }
}

async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => assert.fail("the connection should have been refused"),
    (reason: unknown) => reason as Error,
  );
  const parsed = parseSshHostKeyError(error.message);
  assert.ok(parsed, `not a host key refusal: ${error.message}`);
  return parsed;
}

const sha = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");

test("host keys: unknown asks, confirmed connects and is stored, rotated is refused", { skip: !enabled, timeout: 120_000 }, async () => {
  const sshd = await startTestSshd();
  try {
    await withoutSshAgent(async () => {
      const store = join(sshd.dir, "orvlet", "ssh", "known_hosts");
      const userFile = join(sshd.dir, "user-ssh", "known_hosts");
      await mkdir(join(sshd.dir, "user-ssh"), { recursive: true });
      await writeFile(userFile, "# the user's own file\n");
      const userFileHash = await sha(userFile);
      const knownHosts = new SshKnownHosts({ orvletStorePath: store, readOnlyFiles: [{ source: "user", path: userFile }] });
      const fingerprint = await sshd.fingerprint();

      // 1. Unknown host: refused before authentication, with the key's fingerprint; nothing stored.
      const unknown = await refusal(detectWith(sshd, knownHosts));
      assert.equal(unknown.problem.kind, "unknown");
      assert.equal(unknown.problem.fingerprint, fingerprint, "the prompt shows the server's real fingerprint");
      assert.equal(unknown.problem.keyType, "ssh-ed25519");
      assert.equal(unknown.problem.port, sshd.port);
      assert.match(unknown.displayMessage, /can't be established/u);
      assert.equal(existsSync(store), false, "an unconfirmed key is never stored");

      // 2. A confirmation for a different fingerprint is not accepted.
      const wrong = await refusal(
        detectWith(sshd, knownHosts, { confirmedHostKeys: [{ host: "127.0.0.1", port: sshd.port, fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }] }),
      );
      assert.equal(wrong.problem.kind, "unknown");
      assert.equal(existsSync(store), false);

      // 3. The user confirms the shown fingerprint: the connection runs a command and the key is stored.
      const environment = await detectWith(sshd, knownHosts, { confirmedHostKeys: [{ host: "127.0.0.1", port: sshd.port, fingerprint }] });
      assert.equal(environment.platform, "darwin");
      const stored = await readFile(store, "utf8");
      assert.equal(stored.trim(), `[127.0.0.1]:${sshd.port} ${await sshd.publicKeyLine()}`);

      // 4. Later connections use the stored key without asking.
      assert.equal((await detectWith(sshd, knownHosts)).platform, "darwin");

      // 5. The server's key is rotated: a hard refusal naming Orvlet's store, even with a confirmation.
      await sshd.rotateHostKey();
      const rotatedFingerprint = await sshd.fingerprint();
      assert.notEqual(rotatedFingerprint, fingerprint);
      const changed = await refusal(
        detectWith(sshd, knownHosts, { confirmedHostKeys: [{ host: "127.0.0.1", port: sshd.port, fingerprint: rotatedFingerprint }] }),
      );
      assert.equal(changed.problem.kind, "changed");
      assert.equal(changed.problem.fingerprint, rotatedFingerprint);
      assert.equal(changed.problem.conflict?.source, "orvlet");
      assert.equal(changed.problem.conflict?.fingerprint, fingerprint);
      assert.match(changed.displayMessage, /has changed[\s\S]*man-in-the-middle/u);
      assert.equal((await readFile(store, "utf8")).trim(), stored.trim(), "a refused key never replaces the stored one");

      // 6. The user explicitly forgets the stored key: the host is unknown again and asks.
      assert.equal(await knownHosts.forget("127.0.0.1", sshd.port), 1);
      const again = await refusal(detectWith(sshd, knownHosts));
      assert.equal(again.problem.kind, "unknown");
      assert.equal(again.problem.fingerprint, rotatedFingerprint);

      // 7. A key in the user's known_hosts is honoured and that file is never written.
      await writeFile(userFile, `# the user's own file\n[127.0.0.1]:${sshd.port} ${await sshd.publicKeyLine()}\n`);
      const userHashWithKey = await sha(userFile);
      assert.notEqual(userHashWithKey, userFileHash);
      assert.equal((await detectWith(sshd, knownHosts)).platform, "darwin");
      assert.equal(await sha(userFile), userHashWithKey, "the user's known_hosts is read-only");
      assert.equal((await readFile(store, "utf8")).trim(), "", "a key known from the user's file is not copied into Orvlet's store");

      // 8. A user file marking the key @revoked is a refusal.
      await writeFile(userFile, `@revoked [127.0.0.1]:${sshd.port} ${await sshd.publicKeyLine()}\n[127.0.0.1]:${sshd.port} ${await sshd.publicKeyLine()}\n`);
      const revoked = await refusal(detectWith(sshd, knownHosts));
      assert.equal(revoked.problem.kind, "revoked");

      // 9. A key in the user's file that differs from the server's (the user's entry is stale) is a
      //    refusal that tells the user to fix their own file.
      await writeFile(userFile, `[127.0.0.1]:${sshd.port} ssh-ed25519 ${(await readFile(join(sshd.dir, "client_ed25519.pub"), "utf8")).split(/\s+/u)[1]}\n`);
      const stale = await refusal(detectWith(sshd, knownHosts));
      assert.equal(stale.problem.kind, "changed");
      assert.equal(stale.problem.conflict?.source, "user");
      assert.match(stale.displayMessage, /ssh-keygen -R/u);
    });
  } finally {
    await sshd.stop();
  }
});

test("host keys: every jump-host hop is verified", { skip: !enabled, timeout: 120_000 }, async () => {
  const bastion = await startTestSshd();
  const inner = await startTestSshd();
  try {
    await withoutSshAgent(async () => {
      const store = join(bastion.dir, "orvlet-known_hosts");
      const knownHosts = new SshKnownHosts({ orvletStorePath: store, readOnlyFiles: [] });
      // The inner server accepts the bastion's client key too, so one key serves both hops.
      await writeFile(join(inner.dir, "authorized_keys"), await readFile(`${bastion.clientKey}.pub`), { mode: 0o600 });
      const privateKey = await readFile(bastion.clientKey);
      const hop = { host: "127.0.0.1", port: bastion.port, username: userInfo().username, privateKey };
      const endpoint = { host: "localhost", port: inner.port, username: userInfo().username, privateKey };

      // The first hop is unknown: the refusal names the bastion, not the final host.
      const first = await refusal(openSshSession(endpoint, { knownHosts, jumpHosts: [hop] }));
      assert.equal(first.problem.port, bastion.port);
      assert.equal(first.problem.fingerprint, await bastion.fingerprint());

      // After confirming the bastion, the final host (reached through the bastion) asks next.
      const confirmed = [{ host: "127.0.0.1", port: bastion.port, fingerprint: await bastion.fingerprint() }];
      const second = await refusal(openSshSession(endpoint, { knownHosts, jumpHosts: [hop], confirmedHostKeys: confirmed }));
      assert.equal(second.problem.host, "localhost");
      assert.equal(second.problem.port, inner.port);
      assert.equal(second.problem.fingerprint, await inner.fingerprint());

      confirmed.push({ host: "localhost", port: inner.port, fingerprint: await inner.fingerprint() });
      const session = await openSshSession(endpoint, { knownHosts, jumpHosts: [hop], confirmedHostKeys: confirmed });
      try {
        const output = await new Promise<string>((resolve, reject) => {
          session.client.exec("printf %s \"$HOME\"", (error, channel) => {
            if (error) return reject(error);
            let text = "";
            channel.on("data", (chunk: Buffer) => (text += chunk.toString()));
            channel.on("close", () => resolve(text));
          });
        });
        assert.equal(output, inner.home, "the command ran on the inner server, reached through the bastion");
      } finally {
        session.close();
      }
      assert.match(inner.log(), /Accepted publickey/u);
      assert.match(bastion.log(), /Accepted publickey/u);
      const storedLines = (await readFile(store, "utf8")).trim().split("\n");
      assert.equal(storedLines.length, 2, "both hops' keys are stored");

      // The bastion's key rotates: the route is refused at the first hop.
      await bastion.rotateHostKey();
      const rotated = await refusal(openSshSession(endpoint, { knownHosts, jumpHosts: [hop] }));
      assert.equal(rotated.problem.kind, "changed");
      assert.equal(rotated.problem.port, bastion.port);
    });
  } finally {
    await inner.stop();
    await bastion.stop();
  }
});
