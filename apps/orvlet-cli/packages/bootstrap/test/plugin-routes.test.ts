// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/plugin-routes.test.ts
// Plugin HTTP routes (specs/plugin-surfaces.md, "HTTP routes"): a plugin extension answers on
// 127.0.0.1 only with its token; browsers (Origin), foreign Host headers, oversize bodies, unknown
// paths and wrong methods are refused; slow handlers time out; a user extension cannot register a
// route; the discovery file is private and removed on dispose.
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadSessionExtensions, readExtensionErrors } from "../src/extensions/index.ts";

const PLUGIN_EXTENSION = `
export default function (orvlet: any) {
  orvlet.registerRoute({ method: "GET", path: "/status", handler: (req: any) => ({ body: { ok: true, query: req.query, has: Object.keys(req).sort() } }) });
  orvlet.registerRoute({ method: "POST", path: "/notes", maxBodyBytes: 64, handler: (req: any) => ({ status: 201, body: "stored " + req.body }) });
  orvlet.registerRoute({ method: "GET", path: "/slow", handler: () => new Promise(() => {}) });
  orvlet.registerRoute({ method: "GET", path: "/broken", handler: () => { throw new Error("broken"); } });
}
`;

interface Reply {
  status: number;
  body: string;
}

function call(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = request(
      { host: "127.0.0.1", port: target.port, path: `${target.pathname}${target.search}`, method: options.method ?? "GET", headers: options.headers ?? {} },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function fixture(t: test.TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-plugin-routes-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(root, "project");
  const plugin = join(root, "plugin");
  await mkdir(join(home, ".orvlet", "extensions"), { recursive: true });
  await mkdir(project, { recursive: true });
  await mkdir(join(plugin, "extensions"), { recursive: true });
  await writeFile(join(plugin, "extensions", "bridge.ts"), PLUGIN_EXTENSION);
  return { home, project, plugin, env: { HOME: home } as NodeJS.ProcessEnv };
}

test("a plugin extension serves its routes on 127.0.0.1 with its token and within limits", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const session = await loadSessionExtensions({
    env: f.env,
    workspacePath: f.project,
    plugins: [{ id: "notes@local", rootPath: f.plugin, enabled: true }],
    sessionId: "session-routes",
  });
  const folder = join(f.home, ".orvlet", "v2", "run", "plugin-routes");
  const [pluginFolder] = await readdir(folder);
  assert.ok(pluginFolder);
  const [file] = await readdir(join(folder, pluginFolder));
  const discovery = JSON.parse(await readFile(join(folder, pluginFolder, file!), "utf8")) as { url: string; token: string; routes: unknown[] };
  assert.equal((await stat(join(folder, pluginFolder, file!))).mode & 0o777, 0o600);
  assert.equal((await stat(join(folder, pluginFolder))).mode & 0o777, 0o700);
  assert.match(discovery.url, /^http:\/\/127\.0\.0\.1:\d+$/u);
  assert.equal(discovery.routes.length, 4);
  const port = new URL(discovery.url).port;
  const auth = { Authorization: `Bearer ${discovery.token}`, Host: `127.0.0.1:${port}` };

  const ok = await call(`${discovery.url}/status?x=1`, { headers: auth });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body), { ok: true, query: { x: "1" }, has: ["body", "method", "path", "query"] }, "the handler gets the request only");

  assert.equal((await call(`${discovery.url}/status`, { headers: { Host: `127.0.0.1:${port}` } })).status, 401, "no token");
  assert.equal((await call(`${discovery.url}/status`, { headers: { ...auth, Authorization: `Bearer ${"0".repeat(64)}` } })).status, 401);
  assert.equal((await call(`${discovery.url}/status`, { headers: { ...auth, Origin: "https://example.com" } })).status, 403, "browsers are refused");
  assert.equal((await call(`${discovery.url}/status`, { headers: { ...auth, Host: `attacker.example:${port}` } })).status, 403, "DNS rebinding is refused");
  assert.equal((await call(`${discovery.url}/missing`, { headers: auth })).status, 404);
  assert.equal((await call(`${discovery.url}/status`, { method: "POST", headers: auth })).status, 405);

  // Failed calls free their slots: more failures than slots are all answered 500, never 429.
  for (let index = 0; index < 6; index += 1) {
    assert.equal((await call(`${discovery.url}/broken`, { headers: auth })).status, 500);
  }
  const posted = await call(`${discovery.url}/notes`, { method: "POST", headers: { ...auth, "Content-Type": "text/plain" }, body: "hi" });
  assert.deepEqual(posted, { status: 201, body: "stored hi" });
  assert.equal((await call(`${discovery.url}/notes`, { method: "POST", headers: auth, body: "x".repeat(65) })).status, 413);

  const slow = await Promise.all([1, 2, 3, 4].map(() => call(`${discovery.url}/slow`, { headers: auth })));
  assert.deepEqual(slow.map((reply) => reply.status), [504, 504, 504, 504], "a handler that never answers times out");
  assert.equal(
    (await call(`${discovery.url}/status`, { headers: auth })).status,
    429,
    "handlers that never finished keep their slots",
  );

  session.dispose();
  await new Promise((resolve) => setTimeout(resolve, 200));
  await assert.rejects(readFile(join(folder, pluginFolder, file!), "utf8"), "the discovery file is removed");
  await assert.rejects(call(`${discovery.url}/status`, { headers: auth }), "the listener is closed");
});

test("a user extension cannot register routes", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.home, ".orvlet", "extensions", "user.ts"), 'export default (o: any) => o.registerRoute({ method: "GET", path: "/x", handler: () => ({}) });');
  const session = await loadSessionExtensions({ env: f.env, workspacePath: f.project, plugins: [], sessionId: "s" });
  session.dispose();
  assert.match(JSON.stringify(readExtensionErrors("user:user")), /only extensions from a plugin can serve HTTP routes/);
});

test("a plugin serves at most 16 routes across all its extensions", async (t) => {
  const f = await fixture(t);
  const nine = (prefix: string) =>
    `export default (o: any) => { for (let i = 0; i < 9; i++) o.registerRoute({ method: "GET", path: "/${prefix}" + i, handler: () => ({}) }); };`;
  await writeFile(join(f.plugin, "extensions", "bridge.ts"), nine("a"));
  await writeFile(join(f.plugin, "extensions", "second.ts"), nine("b"));
  const session = await loadSessionExtensions({
    env: f.env,
    workspacePath: f.project,
    plugins: [{ id: "notes@local", rootPath: f.plugin, enabled: true }],
    sessionId: "session-cap",
  });
  try {
    const folder = join(f.home, ".orvlet", "v2", "run", "plugin-routes");
    const [pluginFolder] = await readdir(folder);
    const [file] = await readdir(join(folder, pluginFolder!));
    const discovery = JSON.parse(await readFile(join(folder, pluginFolder!, file!), "utf8")) as { routes: unknown[] };
    assert.equal(discovery.routes.length, 16);
    const errors = JSON.stringify([readExtensionErrors("plugin:notes@local:bridge"), readExtensionErrors("plugin:notes@local:second")]);
    assert.match(errors, /at most 16 routes/u);
  } finally {
    session.dispose();
  }
});
