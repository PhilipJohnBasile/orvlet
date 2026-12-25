import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir, mkdir, copyFile, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Disposable native process, using an existing read-only fixture; never changes user settings. */
export async function startNativeVision(root, directory) {
  const binary = process.env.ORVLET_VISION_ENGINE_BINARY ?? join(root, "packages/desktop/resources/orvlet-engine/orvlet-engine");
  const cachedSource = process.env.ORVLET_VISION_MODEL_DIR ?? join(homedir(), ".cache/huggingface/hub/models--mlx-community--SmolVLM2-500M-Video-Instruct-mlx/snapshots/fa57db46815177fbdfd65cc85a2b3416a8332268");
  // The external-folder loader requires ordinary files; clone the read-only HF symlinks on APFS.
  const source = join(directory, "model-library", "vision");
  await mkdir(source, { recursive: true });
  for (const name of await readdir(cachedSource)) {
    await copyFile(join(cachedSource, name), join(source, name), constants.COPYFILE_FICLONE);
  }
  async function artifactHashes() {
    const entries = await readdir(source, { recursive: true, withFileTypes: true });
    const hashes = {};
    for (const entry of entries.filter((item) => item.isFile() || item.isSymbolicLink()).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(entry.parentPath, entry.name);
      hashes[path.slice(source.length + 1)] = createHash("sha256").update(await readFile(path)).digest("hex");
    }
    assert.ok(Object.keys(hashes).some((name) => name.endsWith(".safetensors")));
    assert.ok(Object.keys(hashes).some((name) => name.includes("tokenizer")));
    assert.ok(hashes["config.json"]);
    return hashes;
  }
  const artifactsBefore = await artifactHashes();
  const sha256 = createHash("sha256").update(await readFile(binary)).digest("hex");
  const token = randomBytes(32).toString("hex"), pending = new Map();
  const child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"] });
  let tail = "", endpoint, stderr = "", readyDone, readyFail;
  const ready = new Promise((resolve, reject) => { readyDone = resolve; readyFail = reject; });
  const timeout = setTimeout(() => readyFail(Error("Native vision engine readiness timeout")), 30_000);
  child.stdout.on("data", (chunk) => {
    tail += chunk;
    for (;;) {
      const at = tail.indexOf("\n"); if (at < 0) break;
      const line = tail.slice(0, at); tail = tail.slice(at + 1); if (!line) continue;
      try {
        const message = JSON.parse(line);
        if (message.type === "ready") { endpoint = `http://127.0.0.1:${message.port}`; clearTimeout(timeout); readyDone(); }
        if (message.type === "response") {
          const item = pending.get(message.id); if (!item) continue;
          pending.delete(message.id); clearTimeout(item.timer);
          if (message.ok) item.resolve(message.result); else item.reject(Error(message.error?.message ?? "Engine command failed"));
        }
      } catch (error) { readyFail(error); }
    }
  });
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8000); });
  child.once("error", readyFail);
  child.once("exit", () => { clearTimeout(timeout); readyFail(Error("Engine exited")); for (const item of pending.values()) { clearTimeout(item.timer); item.reject(Error("Engine exited")); } pending.clear(); });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.stdin.end(); const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
    await exited; clearTimeout(kill);
  };
  function command(method, params = {}) {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(Error(`${method} timed out`)); }, 60_000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ type: "request", id, method, params }) + "\n");
    });
  }
  child.stdin.write(JSON.stringify({ type: "hello", protocol: 1, token, options: { home: "/nonexistent", stateDirectory: join(directory, "native-state"), idleUnloadSeconds: 0, promptReuse: false, libraryFolders: [{ id: "brief", path: join(directory, "model-library") }] } }) + "\n");
  try {
    await ready;
    const models = await command("listModels", { refresh: true });
    const model = models.find((item) => item.capabilities?.includes("vision"));
    assert.ok(model, JSON.stringify(models.map(({ id, kind, format, capabilities }) => ({ id, kind, format, capabilities })))); await command("load", { model: model.id, contextTokens: 8192 });
    const evidence = { sha256, model: model.id, source, artifactsBefore, calls: [] };
    return { evidence, async stop() {
      await stop();
      evidence.artifactsAfter = await artifactHashes();
      assert.deepEqual(evidence.artifactsAfter, artifactsBefore, "native inference must not modify model artifacts");
      await rm(join(directory, "model-library"), { recursive: true, force: true });
    }, async generate(body) {
      const response = await fetch(endpoint + "/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ model: model.id, messages: body.messages, stream: false, temperature: 0, max_tokens: 384, chat_template_kwargs: { enable_thinking: false } }), signal: AbortSignal.timeout(40_000) });
      assert.equal(response.status, 200, `native vision request failed: ${stderr}`);
      const result = await response.json();
      evidence.calls.push({ finishReason: result.choices?.[0]?.finish_reason, text: result.choices?.[0]?.message?.content, usage: result.usage });
      return result;
    } };
  } catch (error) { await stop(); throw error; }
}
