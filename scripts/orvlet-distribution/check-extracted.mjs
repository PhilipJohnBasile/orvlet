// Run under the release runner's loopback-only profile with the extracted orvlet directory.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

const target = process.platform + "-" + process.arch;
assert.ok(process.argv[2], "Provide an extracted archive root");
const root = await realpath(resolve(process.argv[2]));
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
assert.equal(manifest.name, "orvlet-runtime");
const fromServer = createRequire(join(root, "package.json"));
const fromAgent = createRequire(join(root, "agent/orvlet.cjs"));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hashes = {};
const checks = [];
const file = async (path) => {
  const entry = join(root, path);
  assert.equal(await realpath(entry), entry, "Unexpected link in " + path);
  assert.ok((await lstat(entry)).isFile());
  const bytes = await readFile(entry);
  assert.ok(bytes.length > 0);
  hashes[path] = sha(bytes);
  return bytes;
};

async function nativeAssets() {
  for (const platform of ["darwin-arm64", "linux-arm64", "linux-x64"]) {
    const darwin = platform === "darwin-arm64";
    const pointer = "unsafe_pointer" + (darwin ? "" : ".glibc") + ".node";
    await file("agent/node_modules/unsafe-pointer/prebuilds/" + platform + "/" + pointer);
    await file("agent/node_modules/koffi/build/koffi/" + platform.replace("-", "_") + "/koffi.node");
    await file("node_modules/node-pty/prebuilds/" + platform + "/pty.node");
    if (darwin) {
      const helper = "node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper";
      await file(helper);
      // A private extraction umask can remove group and other access.
      const mode = (await lstat(join(root, helper))).mode;
      assert.equal(mode & 0o700, 0o700);
      assert.equal(mode & 0o6022, 0);
    }
  }
  checks.push("three native target sets and executable Mac helper");
  for (const path of ["node_modules/cpu-features", "node_modules/ssh2/lib/protocol/crypto/build",
    "node_modules/node-pty/build", "node_modules/node-pty/bin", "agent/node_modules/unsafe-pointer/build"]) {
    await assert.rejects(lstat(join(root, path)), { code: "ENOENT" });
  }
  for (const name of ["node-pty", "ssh2", "ws"]) assert.ok(fromServer.resolve(name).startsWith(root + sep));
  for (const name of ["koffi", "unsafe-pointer"]) assert.ok(fromAgent.resolve(name).startsWith(root + sep));
  assert.equal(typeof fromServer("ssh2").Client, "function");
  const api = fromAgent("unsafe-pointer");
  const bytes = Buffer.from([0, 65, 0]);
  const pointer = api.unsafeBigIntPointerOf(bytes.subarray(1));
  assert.equal(api.unsafeCountNonNullBytes(pointer, 0), -1);
  assert.equal(api.unsafeCountNonNullBytes(pointer, 1), -1);
  assert.equal(api.unsafeCountNonNullBytes(pointer, 2), 1);
  assert.throws(() => api.unsafeCountNonNullBytes(pointer, -2), RangeError);
  assert.equal(fromAgent("koffi").sizeof("uint32_t"), 4);
  checks.push("extracted SSH library, Koffi and bounded native pointer access");
}

async function terminal(workspace) {
  const pty = fromServer("node-pty").spawn("/bin/sh", ["-c", "printf ORVLET_PTY_READY"], {
    name: "xterm", cwd: workspace, env: { PATH: "/usr/bin:/bin", HOME: workspace },
  });
  let data = "";
  pty.onData((text) => { data += text; });
  const status = await new Promise((done, reject) => {
    const timeout = setTimeout(() => {
      pty.kill();
      reject(new Error("PTY did not exit"));
    }, 8000);
    pty.onExit((event) => { clearTimeout(timeout); done(event); });
  });
  assert.equal(status.exitCode, 0);
  assert.equal(data, "ORVLET_PTY_READY");
  const loaded = Object.keys(fromAgent.cache).filter((key) => key.endsWith(".node"))
    .map((key) => relative(root, key));
  for (const pattern of ["/unsafe-pointer/prebuilds/" + target + "/", "/node-pty/prebuilds/" + target + "/",
    "/koffi/build/koffi/" + target.replace("-", "_") + "/"]) {
    assert.ok(loaded.some((key) => key.includes(pattern) && Object.hasOwn(hashes, key)));
  }
  checks.push("real native PTY shell output and exit using only packaged modules");
}

async function inspectWeb(origin, secret, workspace) {
  const request = (path, options) => fetch(origin + path, {
    signal: AbortSignal.timeout(5000), redirect: "error", ...options,
  });
  const info = "/api/server-info";
  let denied;
  for (let i = 0; i < 140; i++) {
    try {
      denied = await request(info);
      break;
    } catch (error) {
      if (error.cause?.code !== "ECONNREFUSED") throw error;
      await pause(75);
    }
  }
  assert.equal(denied?.status, 401);
  assert.equal((await request(info + "?token=invalid")).status, 401);
  const valid = await request(info + "?token=" + secret);
  assert.equal(valid.status, 200);
  const metadata = await valid.json();
  assert.equal(metadata.authRequired, true);
  assert.deepEqual(metadata.workspaces, [{ path: workspace, label: basename(workspace) }]);
  const header = valid.headers.get("set-cookie");
  assert.ok(header?.includes("HttpOnly") && header.includes("SameSite=Lax") && !header.includes(secret));
  const cookie = header.split(";")[0];
  const response = await request(info, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), metadata);
  assert.equal((await request(info, { headers: { cookie, origin: "https://example.invalid" } })).status, 403);
  const capability = await request("/api/rpc-host-capability", { method: "POST", headers: { cookie } });
  assert.equal(capability.status, 403);
  checks.push("credential negatives, scoped session cookie, origin and desktop privilege checks");
  const page = await request("/", { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.equal(sha(html), sha(await file("web/index.html")));
  const js = html.match(/<script[^>]+src="(\/assets\/[\w.-]+\.js)"/u)?.[1];
  assert.ok(js, "Missing web entry point");
  const module = await request(js, { headers: { cookie } });
  assert.equal(module.status, 200);
  assert.equal(sha(Buffer.from(await module.arrayBuffer())), sha(await file("web" + js)));
  checks.push("served HTML and JavaScript match extracted assets");
  const WebSocket = fromServer("ws");
  const socket = new WebSocket(new URL("/ws", origin.replace("http:", "ws:")), {
    headers: { cookie, origin }, handshakeTimeout: 5000,
  });
  try {
    await once(socket, "open");
    const closed = once(socket, "close", { signal: AbortSignal.timeout(8000) });
    socket.close(1000);
    const [code] = await closed;
    assert.equal(code, 1000);
  } finally {
    socket.terminate();
  }
  checks.push("authenticated WebSocket session opens and closes normally");
}

async function web(home, workspace) {
  const runner = join(root, "bin/orvlet.mjs");
  const child = spawn(process.execPath, [runner, "--web", "--no-open", "--host", "127.0.0.1", "--workspace", workspace], {
    cwd: workspace, stdio: ["ignore", "pipe", "pipe"],
    env: {
      HOME: home, USERPROFILE: home, PATH: "/usr/bin:/bin", TMPDIR: home,
      ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: "1", ORVLET_DISABLE_ORVLET_ENGINE: "1",
      ORVLET_LOCAL_RUNTIME_DETECTION: "off", ORVLET_PURE_CPU: "1",
    },
  });
  // The launcher prints a temporary credential. Never retain or echo its output.
  child.stderr.resume();
  const closed = once(child, "close", { signal: AbortSignal.timeout(35000) });
  let origin;
  try {
    let url;
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      if (url) return;
      output = (output + chunk).slice(-4096);
      const match = output.match(/Local:\s+(http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+)\r?\n/u);
      if (match) {
        url = new URL(match[1]);
        output = "";
      }
    });
    for (let i = 0; !url && child.exitCode === null && i < 100; i++) await pause(50);
    assert.ok(url, "Runner failed to announce a protected loopback address");
    origin = url.origin;
    await inspectWeb(origin, url.searchParams.get("token"), workspace);
  } finally {
    child.kill("SIGTERM");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 4500);
    try {
      const [code, signal] = await closed;
      assert.ok(code === 0 && !signal, "Runner exited unexpectedly");
    } finally {
      clearTimeout(timeout);
    }
  }
  await assert.rejects(fetch(origin, { signal: AbortSignal.timeout(2000) }),
    (error) => error.cause?.code === "ECONNREFUSED");
  checks.push("graceful shutdown and closed listener");
}

const home = await mkdtemp(join(tmpdir(), "orvlet-archive-"));
try {
  const workspace = join(home, "scratch");
  await mkdir(workspace);
  for (const path of ["bin/orvlet.mjs", "server/entry-http.js", "agent/orvlet.cjs"]) await file(path);
  await nativeAssets();
  await terminal(workspace);
  await web(home, workspace);
  console.log(JSON.stringify({ passed: true, node: process.version, target, version: manifest.orvletReleaseVersion, checks, hashes }, null, 2));
} finally {
  await rm(home, { recursive: true, force: true });
}
