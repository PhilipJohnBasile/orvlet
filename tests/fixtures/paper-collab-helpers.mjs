// Helpers for tests/fixtures/paper-collab-real-app.mjs (ledger row 1481): loopback HTTPS for the
// scripted co-edit guests and an isolated Electron launch of the built desktop app.
import assert from "node:assert/strict";
import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { connect, checkServerIdentity } from "node:tls";

export function freePort() {
  return new Promise((resolveFree, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolveFree(address.port));
    });
  });
}

/** Reads the listener's certificate without trusting it; returns it only if its fingerprint is the shown one. */
export function pinCertificate(port, shownFingerprint) {
  return new Promise((resolvePin, reject) => {
    const socket = connect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
      const peer = socket.getPeerX509Certificate();
      socket.end();
      if (!peer) return reject(new Error("no certificate"));
      if (peer.fingerprint256 !== shownFingerprint) return reject(new Error("fingerprint mismatch"));
      resolvePin(peer.toString());
    });
    socket.once("error", reject);
  });
}

/** One HTTPS request to the co-edit listener, trusting only the pinned certificate. */
export function call(port, ca, { method = "GET", path, token, body, signal }) {
  return new Promise((resolveCall, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        ca,
        agent: false,
        checkServerIdentity: (_host, cert) => checkServerIdentity("127.0.0.1", cert),
        headers: {
          host: `127.0.0.1:${port}`,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(payload ? { "content-type": "application/json" } : {}),
        },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          let parsed = null;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString());
          } catch {
            parsed = null;
          }
          resolveCall({ status: response.statusCode ?? 0, body: parsed });
        });
      },
    );
    request.on("error", reject);
    signal?.addEventListener("abort", () => request.destroy(new Error("aborted")), { once: true });
    if (payload) request.write(payload);
    request.end();
  });
}


/** The built desktop app with a disposable HOME and profile, mock keychain and a 180 s launch timeout. */
export async function launchPaperDesktop({ fixture, sourceRoot, desktopPath, onPid }) {
  const require = createRequire(join(sourceRoot, "packages/desktop/package.json"));
  const { _electron } = require("playwright-core");
  const profile = join(fixture.home, "electron-profile");
  const env = {
    ...fixture.env,
    ORVLET_DESKTOP_HOME_DIR: fixture.home,
    ORVLET_DESKTOP_USER_DATA_DIR: profile,
    ORVLET_DESKTOP_SESSION_DATA_DIR: join(fixture.home, "electron-session"),
    ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet paper collab ${process.pid}`,
    ORVLET_HOME: join(fixture.home, ".orvlet"),
    ORVLET_LOCAL_RUNTIME_DETECTION: "off",
    ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
  };
  for (const variable of ["HOME", "ORVLET_DESKTOP_USER_DATA_DIR", "ORVLET_DESKTOP_SESSION_DATA_DIR", "ORVLET_HOME"]) {
    assert.ok(String(env[variable] ?? "").startsWith(fixture.home), `${variable} points into the disposable home`);
  }
  assert.equal(env.SSH_AUTH_SOCK, undefined, "the owner's SSH agent is not passed to the app");
  const launched = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", `--user-data-dir=${profile}`, desktopPath],
    cwd: desktopPath,
    env,
    timeout: 180_000,
  });
  onPid(launched.process().pid); // Registered before any wait, so teardown can kill the group.
  return launched;
}

