// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  WINDOWS_ADMINISTRATORS_SID,
  WINDOWS_SYSTEM_SID,
  buildWindowsTerminalHostPipePath,
  computeTerminalHostClientProof,
  computeTerminalHostServerProof,
  ensurePrivateDirectory,
  evaluateWindowsAclAudit,
  isValidWindowsNamedPipePath,
  parseWhoamiUserSid,
  verifyTerminalHostProof,
  windowsAclToolPaths,
  type WindowsAclExec,
} from "@orvlet/shared/windows-acl";
import { connectOnce } from "../src/terminal/terminalHost/terminalHostClient.js";
import {
  TERMINAL_HOST_PROTOCOL_VERSION,
  resolveTerminalHostEndpoint,
  terminalHostPaths,
} from "../src/terminal/terminalHost/terminalHostProtocol.js";
import { runTerminalHostServer } from "../src/terminal/terminalHost/terminalHostServer.js";

const FAKE_USER_SID = "S-1-5-21-100000-200000-300000-1001";

test("parseWhoamiUserSid and evaluateWindowsAclAudit enforce strict owner, protected ACL, and SID allowlist", () => {
  assert.equal(parseWhoamiUserSid('"DESKTOP\\alice","S-1-5-21-100000-200000-300000-1001"\r\n'), FAKE_USER_SID);
  assert.equal(parseWhoamiUserSid("garbage"), null);

  const valid = evaluateWindowsAclAudit({
    me: FAKE_USER_SID,
    owner: FAKE_USER_SID,
    protected: true,
    rules: [
      { sid: FAKE_USER_SID, type: "Allow" },
      { sid: WINDOWS_SYSTEM_SID, type: "Allow" },
      { sid: WINDOWS_ADMINISTRATORS_SID, type: "Allow" },
    ],
  });
  assert.equal(valid.ok, true);

  assert.equal(
    evaluateWindowsAclAudit({
      me: FAKE_USER_SID,
      owner: "S-1-5-21-999-999-999-1002",
      protected: true,
      rules: [{ sid: FAKE_USER_SID, type: "Allow" }],
    }).ok,
    false,
  );
  assert.equal(
    evaluateWindowsAclAudit({
      me: FAKE_USER_SID,
      owner: FAKE_USER_SID,
      protected: false,
      rules: [{ sid: FAKE_USER_SID, type: "Allow" }],
    }).ok,
    false,
  );
  for (const badSid of ["S-1-1-0", "S-1-5-32-545", "S-1-5-21-100000-200000-300000-1005"]) {
    const verdict = evaluateWindowsAclAudit({
      me: FAKE_USER_SID,
      owner: FAKE_USER_SID,
      protected: true,
      rules: [
        { sid: FAKE_USER_SID, type: "Allow" },
        { sid: badSid, type: "Allow" },
      ],
    });
    assert.equal(verdict.ok, false, `expected rejection for SID ${badSid}`);
  }
});

test("ensurePrivateDirectory on win32 hardens via icacls, audits via sanitized PowerShell env, and rejects symlinks", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-win-acl-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const targetDir = join(base, "th");

  const calls: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
  const tools = windowsAclToolPaths();
  const execMock: WindowsAclExec = async (cmd, args, options) => {
    calls.push({ cmd, args, env: options.env });
    if (cmd === tools.whoami) {
      return { stdout: `"HOST\\dev","${FAKE_USER_SID}"\r\n`, stderr: "" };
    }
    if (cmd === tools.icacls) {
      return { stdout: "processed 1 files", stderr: "" };
    }
    if (cmd === tools.powershell) {
      assert.equal(options.env?.ORVLET_ACL_PATH, targetDir);
      assert.equal(options.env?.PSModulePath, undefined);
      return {
        stdout: JSON.stringify({
          me: FAKE_USER_SID,
          owner: FAKE_USER_SID,
          protected: true,
          rules: [
            { sid: FAKE_USER_SID, type: "Allow" },
            { sid: WINDOWS_SYSTEM_SID, type: "Allow" },
            { sid: WINDOWS_ADMINISTRATORS_SID, type: "Allow" },
          ],
        }),
        stderr: "",
      };
    }
    throw new Error(`unexpected command: ${cmd}`);
  };

  await ensurePrivateDirectory(targetDir, {
    platform: "win32",
    hardenWindows: true,
    exec: execMock,
  });
  assert.deepEqual(
    calls.map((c) => c.cmd),
    [tools.whoami, tools.icacls, tools.icacls, tools.powershell],
  );
  // The hardened folder is given to the current user (an elevated process creates it owned by
  // BUILTIN\Administrators).
  assert.deepEqual(calls[2]!.args, [targetDir, "/setowner", `*${FAKE_USER_SID}`]);
  // The tools run by absolute path from the system folder, never through PATH.
  for (const call of calls) assert.match(call.cmd, /^[A-Za-z]:\\.+\\System32\\/u);
  assert.ok(calls[1]!.args.includes("/inheritance:r"));
  assert.ok(calls[1]!.args.includes(`*${FAKE_USER_SID}:(OI)(CI)F`));

  const linkDir = join(base, "th-link");
  await symlink(targetDir, linkDir);
  await assert.rejects(
    ensurePrivateDirectory(linkDir, { platform: "win32", hardenWindows: false, exec: execMock }),
    /not private/i,
  );
});

test(
  "Windows ACL hardening runs system tools by absolute path: a whoami.exe earlier on PATH does not answer (live, win32 only)",
  { skip: process.platform !== "win32" },
  async (t) => {
    const base = await mkdtemp(join(tmpdir(), "orvlet-win-acl-path-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const shadow = join(base, "shadow-bin");
    await mkdir(shadow);
    // A real executable named whoami.exe that prints the host name instead of the user SID, as a
    // Git for Windows / MSYS whoami (or a planted binary) earlier on PATH would.
    const tools = windowsAclToolPaths();
    await copyFile(tools.whoami.replace(/whoami\.exe$/u, "hostname.exe"), join(shadow, "whoami.exe"));
    const savedPath = process.env.PATH;
    process.env.PATH = `${shadow};${savedPath ?? ""}`;
    t.after(() => {
      process.env.PATH = savedPath;
    });
    const dir = join(base, "th");
    await ensurePrivateDirectory(dir, { hardenWindows: true });
    await ensurePrivateDirectory(dir, { hardenWindows: false });
  },
);

test(
  "Windows ACL hardening gives a folder owned by BUILTIN\\Administrators to the current user (live, elevated win32 only)",
  async (t) => {
    if (process.platform !== "win32") return t.skip("Windows only");
    const tools = windowsAclToolPaths();
    const { execFileSync } = await import("node:child_process");
    // High mandatory level (S-1-16-12288): only an elevated process may hand a folder to Administrators.
    const groups = execFileSync(tools.whoami, ["/groups", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
    if (!groups.includes("S-1-16-12288")) return t.skip("needs an elevated process");
    const base = await mkdtemp(join(tmpdir(), "orvlet-win-acl-owner-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const dir = join(base, "th");
    await mkdir(dir);
    execFileSync(tools.icacls, [dir, "/setowner", `*${WINDOWS_ADMINISTRATORS_SID}`], { windowsHide: true });
    await assert.rejects(ensurePrivateDirectory(dir, { hardenWindows: false }), /owned by another user/u);
    await ensurePrivateDirectory(dir, { hardenWindows: true });
    await ensurePrivateDirectory(dir, { hardenWindows: false });
  },
);

test("Windows named-pipe validation and mutual HMAC proofs reject malformed paths and tampered proofs", () => {
  const pipe = buildWindowsTerminalHostPipePath();
  assert.equal(isValidWindowsNamedPipePath(pipe), true);
  assert.equal(isValidWindowsNamedPipePath("\\\\localhost\\pipe\\orvlet-th-0123456789abcdef"), false);
  assert.equal(isValidWindowsNamedPipePath("\\\\.\\pipe\\orvlet-th-../bad"), false);

  const clientProof = computeTerminalHostClientProof("secret-token", "aa".repeat(32), "bb".repeat(32));
  const serverProof = computeTerminalHostServerProof("secret-token", "aa".repeat(32), "bb".repeat(32));
  assert.notEqual(clientProof, serverProof);
  assert.equal(verifyTerminalHostProof(clientProof, clientProof), true);
  assert.equal(verifyTerminalHostProof(clientProof, serverProof), false);
});

test("terminal host mutual HMAC-SHA256 mode authenticates valid client, rejects plaintext token, and defeats impostor server", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-th-hmac-"));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));

  const host = await runTerminalHostServer({
    dir,
    authMode: "hmac",
    idleMs: 60_000,
    emptyExitMs: 60_000,
    loadPty: async () => ({ spawn: () => { throw new Error("unused"); } }) as never,
    exit: () => undefined,
  });
  assert.ok(host);
  t.after(() => host.shutdown("test cleanup"));

  // 1. Valid client completes mutual HMAC-SHA256 handshake cleanly.
  const client = await connectOnce(dir, { requireHmac: true });
  assert.equal(client.hostPid, process.pid);
  assert.deepEqual(await client.list(), []);
  client.close();

  // 2. Raw client sending plaintext token is rejected and closed.
  const paths = terminalHostPaths(dir);
  const rawToken = (await readFile(paths.token, "utf8")).trim();
  // The live endpoint: the Unix socket on POSIX, the random named pipe recorded in `pipe` on Windows.
  const { endpoint } = await resolveTerminalHostEndpoint(dir);
  if (process.platform === "win32") assert.equal(isValidWindowsNamedPipePath(endpoint), true);
  const plaintextRejected = await new Promise<boolean>((resolve) => {
    const sock = createConnection(endpoint);
    let sawReady = false;
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      if (chunk.includes('"t":"challenge"')) {
        sock.write(`${JSON.stringify({ t: "hello", v: TERMINAL_HOST_PROTOCOL_VERSION, token: rawToken })}\n`);
      }
      if (chunk.includes('"t":"ready"')) sawReady = true;
    });
    sock.on("close", () => resolve(!sawReady));
  });
  assert.equal(plaintextRejected, true);

  // 3. Impostor server without token cannot authenticate to client and NEVER sees the raw token.
  const fakeDir = await mkdtemp(join(tmpdir(), "orvlet-th-impostor-"));
  await chmod(fakeDir, 0o700);
  t.after(() => rm(fakeDir, { recursive: true, force: true }));
  const fakePaths = terminalHostPaths(fakeDir);
  const secretToken = "deadbeef".repeat(8);
  await writeFile(fakePaths.token, secretToken, { mode: 0o600 });

  let capturedWire = "";
  const impostor = createServer((socket) => {
    socket.setEncoding("utf8");
    socket.write(`${JSON.stringify({ t: "challenge", nonce: "11".repeat(32) })}\n`);
    socket.on("data", (chunk: string) => {
      capturedWire += chunk;
      socket.write(
        `${JSON.stringify({
          t: "ready",
          pid: 99999,
          maxSessions: 16,
          v: TERMINAL_HOST_PROTOCOL_VERSION,
          serverProof: "00".repeat(32),
        })}\n`,
      );
    });
  });
  if (process.platform === "win32") {
    // An impostor named pipe recorded where the client looks for the host's pipe.
    const impostorPipe = buildWindowsTerminalHostPipePath();
    await writeFile(fakePaths.pipe, impostorPipe);
    await new Promise<void>((resolve) => impostor.listen(impostorPipe, resolve));
  } else {
    await new Promise<void>((resolve) => impostor.listen(fakePaths.socket, resolve));
    await chmod(fakePaths.socket, 0o600);
  }
  t.after(() => new Promise<void>((resolve) => impostor.close(() => resolve())));

  if (process.platform === "win32") {
    // An impostor folder with inherited ACLs is refused before any connection, then the same
    // folder hardened like a real host folder reaches the pipe and fails mutual HMAC.
    await assert.rejects(connectOnce(fakeDir, { requireHmac: true }), /not private \((?:ACL inheritance is enabled|owned by another user)\)/i);
    assert.equal(capturedWire, "", "no connection is made to an unhardened folder");
    await ensurePrivateDirectory(fakeDir, { hardenWindows: true });
  }
  await assert.rejects(
    connectOnce(fakeDir, { requireHmac: true }),
    /failed mutual HMAC authentication/i,
  );
  if (process.platform === "win32") assert.notEqual(capturedWire, "", "the hardened impostor pipe was reached");
  assert.equal(capturedWire.includes(secretToken), false, "raw token must never cross wire");
});
