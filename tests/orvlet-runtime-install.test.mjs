// Exercise the generated shell installer with disposable installations and an isolated loopback mirror.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { installScriptSource } from "../scripts/orvlet-distribution/installer.mjs";

const exec = promisify(execFile);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const initial = "2026.12.1.1";
const next = "2026.12.1.2";

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-install-"));
  const bin = join(home, "bin");
  const install = join(home, "run time");
  const script = join(home, "install.sh");
  const folder = join(home, "build/orvlet");
  const entry = join(bin, "orvlet");
  const active = join(install, "current");
  const dist = {};
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    if (req.url === "/latest.json") return res.end(JSON.stringify(dist.manifest));
    if (req.url === "/releases/" + dist.manifest.version + "/" + dist.manifest.tarball) return res.end(dist.archive);
    res.writeHead(404).end();
  });
  t.after(async () => {
    server.close();
    await rm(home, { recursive: true, force: true });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  await writeFile(script, await installScriptSource("http://127.0.0.1:" + server.address().port + "/"));
  await mkdir(join(folder, "bin"), { recursive: true });
  await mkdir(bin);
  const env = {
    PATH: process.env.PATH, HOME: home, TMPDIR: home,
    ORVLET_DIST_HOME: install, ORVLET_DIST_BIN_DIR: bin, COPYFILE_DISABLE: "1",
  };
  const prepare = async (version, { link = false, omit = false, metadata = version } = {}) => {
    await writeFile(join(folder, "package.json"), JSON.stringify({ name: "orvlet-runtime", orvletReleaseVersion: metadata }));
    const launcher = join(folder, "bin/orvlet.mjs");
    await rm(launcher, { force: true });
    if (link) await symlink("../package.json", launcher);
    else if (!omit) await writeFile(launcher, "#!/usr/bin/env node\nconsole.log('" + version + "');\n", { mode: 0o755 });
    const { stdout } = await exec("tar", ["-czf", "-", "-C", join(home, "build"), "orvlet"], { env, encoding: "buffer" });
    dist.archive = stdout;
    dist.manifest = { name: "orvlet", version, tarball: "orvlet-" + version + ".tar.gz", sha256: digest(stdout) };
  };
  const run = () => exec("/bin/sh", [script], { env, timeout: 15000 });
  const current = async () => assert.equal((await exec(entry, [], { env })).stdout.trim(), initial);
  return { install, dist, hits, entry, active, run, current, prepare };
}

test("repeat and upgrade use verified releases and leave the previous release intact", async (t) => {
  const { run, prepare, current, active, entry } = await fixture(t);
  await prepare(initial);
  await run();
  await current();
  const prior = await readlink(active);
  await writeFile(join(prior, "keep-me"), "preserved");
  await run();
  await current();
  await prepare(next);
  await run();
  assert.equal((await exec(entry)).stdout.trim(), next);
  assert.equal(await readFile(join(prior, "keep-me"), "utf8"), "preserved");
});

test("reject malformed manifests before downloading or selecting a destination", async (t) => {
  const { dist, prepare, run, hits, current } = await fixture(t);
  await prepare(initial);
  await run();
  await prepare(next);
  const valid = dist.manifest;
  for (const patch of [{ version: "../elsewhere" }, { version: "2026.2.30.1" }, { name: "foreign" },
    { tarball: "wrong-name.tar.gz" }, { sha256: "empty" }]) {
    hits.length = 0;
    dist.manifest = { ...valid, ...patch };
    await assert.rejects(run(), /Invalid release manifest/u);
    assert.deepEqual(hits, ["/latest.json"]);
    await current();
  }
});

test("corruption, links, missing launcher and inconsistent version cannot switch the active runtime", async (t) => {
  const { dist, prepare, run, active, current } = await fixture(t);
  await prepare(initial);
  await run();
  const original = await readlink(active);
  await prepare(next);
  dist.manifest.sha256 = "0".repeat(64);
  await assert.rejects(run(), /checksum/u);
  for (const options of [{ link: true }, { omit: true }, { metadata: initial }]) {
    await prepare(next, options);
    await assert.rejects(run());
    assert.equal(await readlink(active), original);
    await current();
  }
});

test("refuse to overwrite unrelated commands or release directories", async (t) => {
  const { entry, run, prepare, install } = await fixture(t);
  await prepare(initial);
  await writeFile(entry, "preserve existing command");
  await assert.rejects(run(), /existing command/u);
  assert.equal(await readFile(entry, "utf8"), "preserve existing command");
  await rm(entry);
  const path = join(install, "releases", initial);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "existing"), "preserved");
  await assert.rejects(run(), /existing release/u);
  assert.equal(await readFile(join(path, "existing"), "utf8"), "preserved");
});

test("upgrade a legacy launcher without rewriting it and reject a foreign current link", async (t) => {
  const { active, entry, install, prepare, run, current } = await fixture(t);
  const launcher = '#!/usr/bin/env sh\nexec node "' + active + '/bin/orvlet.mjs" "$@"\n';
  await writeFile(entry, launcher, { mode: 0o755 });
  await mkdir(install);
  await symlink(join(install, "unrelated"), active);
  await prepare(initial);
  await assert.rejects(run(), /unrelated current path/u);
  assert.equal(await readlink(active), join(install, "unrelated"));
  await rm(active);
  await run();
  assert.equal(await readFile(entry, "utf8"), launcher);
  await current();
});
