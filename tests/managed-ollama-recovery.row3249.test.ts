import assert from "node:assert/strict";
import { createServer } from "node:http";
import { link, lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ollamaFixture } from "./fixtures/managed-ollama-fixture.row3249.ts";

const command = { engine: "ollama" };
const markerName = ".orvlet-incomplete";
async function fixture(t: TestContext) {
  const f = await ollamaFixture();
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  const request = (index = 0) => ({ engine: "ollama", revision: f.recipe.revisions[index]!.commit });
  const marker = (index = 0) => join(f.root, "ollama", request(index).revision, markerName);
  return { ...f, request, marker };
}

for (const update of [false, true]) {
  test(`${update ? "update" : "initial install"}: post-record unlink failure survives restart and recovers through explicit commands`, async (t) => {
    const f = await fixture(t);
    const failedIndex = update ? 1 : 0;
    let faultRecord: Awaited<ReturnType<typeof f.record>>;
    const interrupted = f.manager({ removeIncompleteMarker: async (path) => {
      if (path === f.marker(failedIndex)) {
        faultRecord = await f.record();
        throw new Error("Injected post-record marker unlink failure");
      }
      await rm(path, { force: true });
    } });
    t.after(() => interrupted.dispose());
    if (update) await interrupted.install(f.request());
    await assert.rejects(interrupted.install(f.request(failedIndex)), /marker|finalization/);
    assert.equal(faultRecord!.current.revision, f.request(failedIndex).revision);
    assert.equal(await readFile(f.marker(failedIndex), "utf8"), `${f.request(failedIndex).revision}\n`);
    if (update) assert.equal(faultRecord!.previous.revision, f.request().revision);
    await interrupted.dispose();
    const restarted = f.manager(); t.after(() => restarted.dispose()); await restarted.start();
    assert.equal(await readFile(f.marker(failedIndex), "utf8"), `${f.request(failedIndex).revision}\n`, "startup does not finalize");
    if (update) {
      await restarted.rollback(command);
      assert.equal((await f.record()).current.revision, f.request().revision);
      assert.equal((await f.record()).previous.revision, f.request(1).revision);
    }
    await restarted.startEngine(command);
    assert.equal((await restarted.status()).engines[0]!.server.state, "running");
    assert.equal(await lstat(f.marker(failedIndex)).catch(() => null), null);
    await restarted.stopEngine(command);
    if (update) await restarted.install(f.request(1)); // Kept-build swap remains usable.
    await restarted.remove(command);
    assert.equal((await f.record()).current, undefined);
    await restarted.install(f.request(failedIndex));
    assert.equal((await f.record()).current.revision, f.request(failedIndex).revision, "explicit reinstall is no longer stranded");
    await restarted.remove(command);
  });
}

test("Remove can recover a recorded recognized marker directly while unclaimed plausible markers stay untouched", async (t) => {
  const f = await fixture(t); const m = f.manager(); t.after(() => m.dispose());
  await m.install(f.request());
  await writeFile(f.marker(), `${f.request().revision}\n`);
  const unclaimed = join(f.root, "ollama", f.request(1).revision);
  await mkdir(unclaimed); await writeFile(join(unclaimed, markerName), `${f.request(1).revision}\n`);
  await m.remove(command);
  assert.equal(await lstat(f.marker()).catch(() => null), null);
  assert.equal(await readFile(join(unclaimed, markerName), "utf8"), `${f.request(1).revision}\n`);
  assert.match((await m.install(f.request(1))).engines[0]!.current!.installPath, /--[0-9a-f-]+$/u);
});

test("recovery validates every referenced build before deleting any marker; unknown content and linked markers refuse", async (t) => {
  const f = await fixture(t); const m = f.manager(); t.after(() => m.dispose());
  await m.install(f.request()); await m.install(f.request(1));
  await writeFile(f.marker(), `${f.request().revision}\n`);
  await writeFile(f.marker(1), "unknown marker\n");
  await assert.rejects(m.startEngine(command), /marker|unrecognized/);
  assert.equal(await readFile(f.marker(), "utf8"), `${f.request().revision}\n`);
  assert.equal(await readFile(f.marker(1), "utf8"), "unknown marker\n");
  await rm(f.marker(1));
  const external = join(f.directory, "external-marker"); await writeFile(external, `${f.request(1).revision}\n`);
  await symlink(external, f.marker(1));
  await assert.rejects(m.rollback(command), /linked|marker/);
  assert.equal(await readFile(external, "utf8"), `${f.request(1).revision}\n`);
  assert.equal(await readFile(f.marker(), "utf8"), `${f.request().revision}\n`);
  await rm(f.marker(1)); await link(external, f.marker(1));
  await assert.rejects(m.startEngine(command), /linked|marker/);
  assert.equal(await readFile(f.marker(), "utf8"), `${f.request().revision}\n`);
  await rm(f.marker(1)); await writeFile(f.marker(1), `${f.request(1).revision}\n`);
  await writeFile((await f.record()).previous.executablePath, "changed executable");
  await assert.rejects(m.startEngine(command), /changed/);
  assert.equal(await readFile(f.marker(1), "utf8"), `${f.request(1).revision}\n`);
});

test("same-version foreign listener winning after precheck never qualifies a live owned child without a listener", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.root, "ollama", "home"), { recursive: true });
  await writeFile(join(f.root, "ollama", "home", "delay-listen"), "");
  let requests = 0;
  const foreign = createServer((_req, res) => { requests++; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ version: "0.11.3" })); });
  t.after(() => new Promise<void>((resolve) => foreign.close(() => resolve())));
  let foreignPort = 0;
  const m = f.manager({ readyTimeoutMs: 300, pollIntervalMs: 20, portAnswers: async (_host, port) => {
    if (!foreign.listening) { foreignPort = port; await new Promise<void>((resolve) => foreign.listen(port, "127.0.0.1", resolve)); }
    return false; // Models the precheck/foreign bind race, not an already-occupied precheck.
  } });
  t.after(() => m.dispose());
  await m.install(f.request());
  await assert.rejects(m.startEngine(command), /listener|answer|ready/);
  assert.equal((await m.status()).engines[0]!.server.state, "failed");
  assert.equal(foreign.listening, true);
  assert.equal(requests, 0, "identity is checked before accepting or requesting foreign readiness");
  assert.equal((await (await fetch(`http://127.0.0.1:${foreignPort}/api/version`)).json()).version, "0.11.3");
});
