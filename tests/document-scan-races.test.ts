// Run with: pnpm exec tsx --test tests/document-scan-races.test.ts
// Bounded cleanup under races (specs/document-scan-pdf.md, "Bounded cleanup"): Main's document scan
// module with in-memory ports whose helper, helper lookup and preview reads are held open by the test,
// so the interleavings are exact. At most one job runs per window, a window closing at any point leaves
// no job folder, and a retry right after cancel waits for the stopped helper instead of being refused.
import assert from "node:assert/strict";
import test from "node:test";
import { DOCUMENT_SCAN_NO_CROP } from "../packages/shared/src/document-scan.ts";
import { createDocumentScan, type DocumentScanHelperRun, type DocumentScanPorts } from "../packages/desktop/src/main/documentScan.ts";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

interface HelperCall {
  signal: AbortSignal;
  finish(run: DocumentScanHelperRun): void;
}

function fakeScan() {
  const folders = new Set<string>();
  const helperCalls: HelperCall[] = [];
  let running = 0;
  let maxRunning = 0;
  let next = 0;
  let folderCount = 0;
  const gates = { helperPath: null as Promise<void> | null, readFile: null as Promise<void> | null };
  const ports: DocumentScanPorts = {
    pickImages: async () => ["/pages/a.png", "/pages/b.png"],
    pickSavePath: async () => null,
    stat: async () => ({ isFile: true, size: 10 }),
    thumbnail: async () => ({ dataUrl: "data:image/jpeg;base64,AAAA", width: 10, height: 10 }),
    helperPath: async () => {
      if (gates.helperPath) await gates.helperPath;
      return "/bin/helper";
    },
    createJobFolder: async () => {
      const folder = `/job-${++folderCount}`;
      folders.add(folder);
      return folder;
    },
    writeFile: async () => {},
    readFile: async () => {
      if (gates.readFile) await gates.readFile;
      return new Uint8Array([0xff, 0xd8]);
    },
    fileSize: async () => 1234,
    copyFile: async () => {},
    removeFolder: async (path) => {
      folders.delete(path);
    },
    runHelper: (_path, _args, options) => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      const done = deferred<DocumentScanHelperRun>();
      const call: HelperCall = {
        signal: options.signal,
        finish: (run) => {
          running -= 1;
          done.resolve(run);
        },
      };
      helperCalls.push(call);
      return done.promise;
    },
    newId: () => `id-${String(++next).padStart(8, "0")}`,
  };
  const scan = createDocumentScan(ports);
  return {
    scan,
    folders,
    helperCalls,
    gates,
    get maxRunning() {
      return maxRunning;
    },
  };
}

const okLine = JSON.stringify({
  ok: true,
  pageCount: 2,
  pages: [
    { page: 1, pdfText: "ALPHA", preview: "page-1.jpg", width: 612, height: 792 },
    { page: 2, pdfText: "BETA", preview: "page-2.jpg", width: 612, height: 792 },
  ],
});

async function chooseTwo(scan: ReturnType<typeof fakeScan>["scan"], ownerId = 1) {
  const chosen = await scan.choose(ownerId, { keepPageIds: [] });
  assert.ok(chosen.ok);
  return (jobId: string) => ({
    jobId,
    pages: chosen.pages.map((page) => ({ pageId: page.pageId, rotation: 0, crop: DOCUMENT_SCAN_NO_CROP })),
  });
}

test("two runs started together from one window: the second is refused before any await", async () => {
  const f = fakeScan();
  const request = await chooseTwo(f.scan);
  const gate = deferred();
  f.gates.helperPath = gate.promise;
  const first = f.scan.run(1, request("job-race-1"), () => {});
  const second = f.scan.run(1, request("job-race-2"), () => {});
  assert.deepEqual(await second, { ok: false, jobId: "job-race-2", message: "A scan is already running." });
  gate.resolve();
  await tick();
  assert.equal(f.helperCalls.length, 1, "one helper run");
  f.helperCalls[0]!.finish({ lastLine: okLine, stopped: false });
  const answer = await first;
  assert.ok(answer.ok, JSON.stringify(answer));
  assert.equal(f.maxRunning, 1);
  assert.equal(f.folders.size, 1, "the one result waits in one job folder");
  await f.scan.release(1);
  assert.deepEqual([...f.folders], [], "closing the window leaves no job folder");
});

test("the window closes while the helper lookup is pending: no helper starts, no folder is left", async () => {
  const f = fakeScan();
  const request = await chooseTwo(f.scan);
  const gate = deferred();
  f.gates.helperPath = gate.promise;
  const running = f.scan.run(1, request("job-close-early"), () => {});
  await tick();
  await f.scan.release(1);
  gate.resolve();
  const answer = await running;
  assert.equal(answer.ok, false);
  assert.equal(f.helperCalls.length, 0, "no helper starts for a closed window");
  assert.deepEqual([...f.folders], []);
});

test("the window closes while a finished run reads back its previews: the result is dropped with its folder", async () => {
  const f = fakeScan();
  const request = await chooseTwo(f.scan);
  const readGate = deferred();
  f.gates.readFile = readGate.promise;
  const running = f.scan.run(1, request("job-close-late"), () => {});
  await tick();
  assert.equal(f.helperCalls.length, 1);
  // The helper finished on its own; Main is now reading the previews back.
  f.helperCalls[0]!.finish({ lastLine: okLine, stopped: false });
  await tick();
  assert.equal(f.folders.size, 1);
  await f.scan.release(1);
  readGate.resolve();
  const answer = await running;
  assert.equal(answer.ok, false, "a closed window gets no result");
  assert.deepEqual([...f.folders], [], "the job folder is removed without waiting for the next launch");
  await f.scan.releaseAll();
  assert.deepEqual([...f.folders], []);
});

test("the dialog closes (selection released) while previews are read back: no result is kept", async () => {
  const f = fakeScan();
  const request = await chooseTwo(f.scan);
  const readGate = deferred();
  f.gates.readFile = readGate.promise;
  const running = f.scan.run(1, request("job-dialog-close"), () => {});
  await tick();
  f.helperCalls[0]!.finish({ lastLine: okLine, stopped: false });
  await tick();
  await f.scan.discard(1, { releaseSelection: true });
  readGate.resolve();
  const answer = await running;
  assert.equal(answer.ok, false);
  assert.deepEqual([...f.folders], []);
});

test("a retry right after cancel waits for the stopped helper instead of being refused", async () => {
  const f = fakeScan();
  const request = await chooseTwo(f.scan);
  const first = f.scan.run(1, request("job-cancel-1"), () => {});
  await tick();
  assert.equal(f.helperCalls.length, 1);
  await f.scan.cancel(1, "job-cancel-1");
  assert.equal(f.helperCalls[0]!.signal.aborted, true);
  // The retry arrives before the terminated helper has exited.
  const retry = f.scan.run(1, request("job-cancel-2"), () => {});
  await tick();
  assert.equal(f.helperCalls.length, 1, "the retry does not start a second helper while the first is still exiting");
  f.helperCalls[0]!.finish({ lastLine: null, stopped: true });
  assert.deepEqual(await first, { ok: false, jobId: "job-cancel-1", cancelled: true, message: "Scanning was cancelled." });
  await tick();
  assert.equal(f.helperCalls.length, 2, "the retry starts once the stopped helper has exited");
  f.helperCalls[1]!.finish({ lastLine: okLine, stopped: false });
  const answer = await retry;
  assert.ok(answer.ok, JSON.stringify(answer));
  assert.equal(f.maxRunning, 1, "never two helpers at once in one window");
  assert.equal(f.folders.size, 1);
  // A running (not cancelled) job still refuses a second run.
  const third = f.scan.run(1, request("job-cancel-3"), () => {});
  await tick();
  const fourth = await f.scan.run(1, request("job-cancel-4"), () => {});
  assert.deepEqual(fourth, { ok: false, jobId: "job-cancel-4", message: "A scan is already running." });
  f.helperCalls[2]!.finish({ lastLine: okLine, stopped: false });
  assert.ok((await third).ok);
  assert.equal(f.folders.size, 1, "the new result replaced the previous one and its folder");
  await f.scan.releaseAll();
  assert.deepEqual([...f.folders], []);
});

test("closing a window cancels its single pending capture and removes the partial file", async () => {
  const fake = fakeScan();
  const capture = fake.scan.captureCameraPage(1, { deviceId: "camera-1", keepPageIds: [] });
  await tick();
  assert.equal(fake.helperCalls.length, 1);
  assert.equal((await fake.scan.captureCameraPage(1, { deviceId: "camera-1", keepPageIds: [] })).ok, false);
  await fake.scan.release(1);
  const helper = fake.helperCalls[0]!;
  assert.equal(helper.signal.aborted, true);
  helper.finish({ lastLine: null, stopped: true });
  assert.equal((await capture).ok, false);
  assert.equal(fake.folders.size, 0);
});
