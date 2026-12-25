// Row 2830 (specs/orvlet-engine-browser-chat-row2830.md): the real Orvlet Engine serves a static chat page without a key; the key is
// asked for only after the API answers 401. Needs the built engine and ORVLET_TEST_MODEL_FOLDER (a small MLX chat model folder).
// Run: lane.sh gpu <you> -- timeout 600 pnpm exec tsx --test tests/engine-browser-chat-row2830.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const engine = resolve("packages/desktop/resources/orvlet-engine/orvlet-engine");
const modelFolder = process.env.ORVLET_TEST_MODEL_FOLDER;

test("the browser chat page loads without a key, the API asks for one with a 401, and only the engine's own origin may call it", { skip: !modelFolder }, async () => {
  const work = await mkdtemp(join(tmpdir(), "orvlet-chat-"));
  await mkdir(join(work, "state"), { recursive: true });
  const token = randomBytes(32).toString("hex");
  const child = spawn(engine, [], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HOME: work } });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  try {
    const { port } = await new Promise<{ port: number }>((resolveReady, reject) => {
      let tail = "";
      const timer = setTimeout(() => reject(new Error(`Engine ready timed out: ${stderr}`)), 60_000);
      child.stdout.on("data", (chunk) => {
        tail += chunk;
        for (let end; (end = tail.indexOf("\n")) >= 0; ) {
          const line = tail.slice(0, end);
          tail = tail.slice(end + 1);
          if (!line) continue;
          const message = JSON.parse(line) as { type: string; port?: number };
          if (message.type === "ready") { clearTimeout(timer); resolveReady({ port: message.port! }); }
        }
      });
      child.once("exit", (code) => reject(new Error(`Engine exited ${code}: ${stderr}`)));
      child.stdin.write(JSON.stringify({ type: "hello", protocol: 1, token, options: { home: work, stateDirectory: join(work, "state"), idleUnloadSeconds: 0, promptReuse: true, libraryFolders: [{ id: "m", path: modelFolder }] } }) + "\n");
    });
    const base = `http://127.0.0.1:${port}`;
    const page = await fetch(`${base}/chat`);
    const html = await page.text();
    assert.equal(page.status, 200, "the page loads without a key");
    assert.match(page.headers.get("content-type") ?? "", /^text\/html/u);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'.*connect-src 'self'.*frame-ancestors 'none'/u);
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.ok(html.includes("Orvlet Engine chat") && html.includes('fetch("/v1/models"'), "the page is the chat page and calls the API without a key first");
    assert.ok(!/localStorage|sessionStorage|document\.cookie/u.test(html), "the page never stores the key");

    assert.equal((await fetch(`${base}/v1/models`)).status, 401, "the API refuses a request without a key");
    assert.equal((await fetch(`${base}/v1/models`, { headers: { authorization: "Bearer wrong" } })).status, 401, "a wrong key is refused too");
    const models = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${token}`, origin: base } });
    assert.equal(models.status, 200, "the page's own origin with the key is accepted");
    const id = ((await models.json()) as { data: { id: string }[] }).data[0]?.id;
    assert.ok(id, "the key lists the model");
    const chat = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${token}`, origin: base, "content-type": "application/json" }, body: JSON.stringify({ model: id, messages: [{ role: "user", content: "Say hello." }], max_tokens: 8, stream: false }) });
    assert.equal(chat.status, 200, await chat.clone().text());
    assert.ok(((await chat.json()) as { choices: unknown[] }).choices.length > 0);
    const foreign = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${token}`, origin: "http://evil.example" } });
    assert.equal(foreign.status, 403, "a foreign browser origin is refused even with the key");
    assert.equal((await fetch(`${base}/chat`, { method: "POST" })).status, 401, "only GET serves the page");
  } finally {
    child.kill("SIGKILL");
    await rm(work, { recursive: true, force: true });
  }
});
