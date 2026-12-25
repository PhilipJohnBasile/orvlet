import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { runSoundCommand } from "../src/sound-command.ts";

async function fixture(mode = "tone") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sound-session-")));
  const model = join(root, "model"),
    codec = join(root, "codec"),
    python = join(root, "python");
  await mkdir(model);
  await mkdir(codec);
  await writeFile(
    join(model, "config.json"),
    JSON.stringify({
      model_type: "moss_tts_delay",
      architectures: ["MossTTSDelayModel"],
      language_config: { _name_or_path: "Qwen/Qwen3-8B" },
      sampling_rate: 24000,
    }),
  );
  await writeFile(
    join(model, "model.safetensors.index.json"),
    JSON.stringify({ metadata: { total_parameters: 8355492864 } }),
  );
  await writeFile(
    join(codec, "config.json"),
    JSON.stringify({
      model_type: "moss-audio-tokenizer",
      architectures: ["MossAudioTokenizerModel"],
      sampling_rate: 24000,
    }),
  );
  for (const dir of [model, codec]) await writeFile(join(dir, "model.safetensors"), "weights");
  await writeFile(
    python,
    `#!${process.execPath}
const fs = require('node:fs');
const rl = require('node:readline').createInterface({input:process.stdin});
console.log(JSON.stringify({event:'ready', python:'stub', mlx:'stub', mlx_audio:'stub'}));
let n=0;
rl.on('line', line => {
 const r=JSON.parse(line); n++;
 if (${JSON.stringify(mode)} === 'hang') return;
 if (${JSON.stringify(mode)} === 'crash') process.exit(3);
 const a=new Float32Array(26880);
 for(let i=0;i<a.length;i++) a[i]=${mode === "silence" ? "0" : "0.2*Math.sin(i/20)"};
 fs.writeFileSync(r.out, Buffer.from(a.buffer));
 if (${JSON.stringify(mode)} === 'mutate') fs.appendFileSync(${JSON.stringify(join(model, "model.safetensors"))}, 'changed');
 console.log(JSON.stringify({event:'done',sample_rate:24000,samples:a.length,seconds:n}));
});
`,
  );
  await chmod(python, 0o755);
  let output = "",
    error = "";
  const stdout = new Writable({
    write(c, _e, cb) {
      output += c;
      cb();
    },
  });
  const stderr = new Writable({
    write(c, _e, cb) {
      error += c;
      cb();
    },
  });
  const input = new PassThrough();
  const context = { cwd: root, stdout, stderr, stdin: input };
  await runSoundCommand({ ...context, argv: ["new", "p", "--name", "Session"] });
  output = "";
  const argv = [
    "session",
    "p",
    "--python",
    python,
    "--model-dir",
    model,
    "--codec-dir",
    codec,
    "--accept-immutable-models",
  ];
  return {
    root,
    model,
    codec,
    input,
    context,
    argv,
    output: () => output,
    error: () => error,
    project: async () => JSON.parse(await readFile(join(root, "p", "sound-project.json"), "utf8")),
    clean: () => rm(root, { recursive: true, force: true }),
  };
}
const request = (id: string) =>
  JSON.stringify({ id, prompt: "a door slams", duration: 1, seed: 7 }) + "\n";

test("foreground session saves serialized requests through the existing project owner", async () => {
  const f = await fixture();
  try {
    f.input.end(request("first") + request("second"));
    assert.equal(await runSoundCommand({ ...f.context, argv: f.argv }), 0, f.error());
    const events = f
      .output()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      events.map((e) => e.event),
      ["ready", "saved", "saved"],
    );
    assert.equal(events[1].scope, "cold-first-use");
    assert.equal(events[2].scope, "reused");
    assert.equal(events[1].helperGenerationSeconds, 1);
    assert.equal(events[2].helperGenerationSeconds, 2);
    const p = await f.project();
    assert.equal(p.jobs.length, 2);
    assert.ok(p.jobs.every((j: any) => j.state === "completed"));
    assert.equal(p.assets.length, 2);
    for (const a of p.assets) {
      assert.equal(a.source.seed, 7);
      assert.equal(a.source.prompt, "a door slams");
      assert.equal(a.source.settings.sessionId, events[0].sessionId);
      assert.match(a.source.settings.sessionManifestSha256, /^[0-9a-f]{64}$/);
      assert.equal(a.source.settings.sessionPython, "stub");
    }
    assert.equal(p.assets[0].sha256, p.assets[1].sha256);
  } finally {
    await f.clean();
  }
});

test("session rejects malformed, unbounded and unknown request fields without a job", async () => {
  for (const line of [
    '{"id":"bad","prompt":"x","duration":1,"seed":7,"out":"escape"}\n',
    '{"id":"x"}\n',
    "x".repeat(8193) + "\n",
    request("x").trim(),
    JSON.stringify({ id: "x", prompt: "x", duration: 1, seed: 9007199254740992 }) + "\n",
  ]) {
    const f = await fixture();
    try {
      f.input.end(line);
      assert.notEqual(await runSoundCommand({ ...f.context, argv: f.argv }), 0);
      assert.equal((await f.project()).jobs.length, 0);
    } finally {
      await f.clean();
    }
  }
});

test("mutation, silence and helper crash fail closed with no asset", async () => {
  for (const mode of ["mutate", "silence", "crash"]) {
    const f = await fixture(mode);
    try {
      f.input.end(request("bad"));
      assert.equal(await runSoundCommand({ ...f.context, argv: f.argv }), 1, f.error());
      const p = await f.project();
      assert.equal(p.assets.length, 0);
      assert.equal(p.jobs[0].state, "failed");
    } finally {
      await f.clean();
    }
  }
});

test("caller abort cancels active job and closes helper; idle closes without jobs", async () => {
  const f = await fixture("hang");
  try {
    const controller = new AbortController();
    f.input.write(request("cancel"));
    const timer = setInterval(async () => {
      if ((await f.project()).jobs.length) controller.abort();
    }, 20);
    try {
      assert.equal(
        await runSoundCommand({ ...f.context, argv: f.argv, signal: controller.signal }),
        130,
        f.error(),
      );
    } finally {
      clearInterval(timer);
    }
    assert.equal((await f.project()).jobs[0].state, "canceled");
  } finally {
    await f.clean();
  }
  const g = await fixture();
  try {
    assert.equal(await runSoundCommand({ ...g.context, argv: [...g.argv, "--idle-s", "1"] }), 1);
    assert.equal((await g.project()).jobs.length, 0);
  } finally {
    await g.clean();
  }
});

test("identity detects restored-mtime writes, new membership and replaced configuration", async () => {
  const { prepareSoundIdentity } = await import("../src/sound-session-identity.ts");
  const { stat, utimes } = await import("node:fs/promises");
  for (const change of ["weight", "member", "config"]) {
    const f = await fixture();
    try {
      const identity = await prepareSoundIdentity(f.model, f.codec, new AbortController().signal);
      const path = join(f.model, change === "config" ? "config.json" : "model.safetensors");
      const before = await stat(path);
      if (change === "member") await writeFile(join(f.model, "new.json"), "{}");
      else {
        await writeFile(path, change === "weight" ? "changed" : "{}");
        await utimes(path, before.atime, before.mtime);
      }
      await assert.rejects(identity.check(), /inputs changed/);
    } finally {
      await f.clean();
    }
  }
});

test("duplicate ids and queue overflow close admission without replacing saved data", async () => {
  const f = await fixture();
  try {
    f.input.end(request("one") + request("one"));
    assert.equal(await runSoundCommand({ ...f.context, argv: f.argv }), 1);
    const p = await f.project();
    assert.equal(p.assets.length, 1);
    assert.equal(p.jobs.length, 1);
  } finally {
    await f.clean();
  }
  const g = await fixture();
  try {
    g.input.end(Array.from({ length: 33 }, (_, i) => request(`id-${i}`)).join(""));
    assert.notEqual(await runSoundCommand({ ...g.context, argv: g.argv }), 0);
    assert.equal((await g.project()).jobs.length, 0);
  } finally {
    await g.clean();
  }
});

test("input overflow during inference cancels the active job and closes admission", async () => {
  const f = await fixture("hang");
  try {
    f.input.write(request("active"));
    const timer = setInterval(async () => {
      if ((await f.project()).jobs.length) f.input.write("x".repeat(8193));
    }, 20);
    try {
      assert.equal(await runSoundCommand({ ...f.context, argv: f.argv }), 2, f.error());
    } finally {
      clearInterval(timer);
    }
    const p = await f.project();
    assert.equal(p.assets.length, 0);
    assert.equal(p.jobs[0].state, "canceled");
  } finally {
    await f.clean();
  }
});
