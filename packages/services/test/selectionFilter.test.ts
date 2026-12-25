import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import {
  SELECTION_FILTER_MAX_BYTES,
  type SelectionFilterRequest,
} from "../../shared/src/selection-filter.ts";
import { createWorkspaceTextFileEditor } from "../src/file/workspaceTextFileEdit.ts";
import { createSelectionFilterRunner } from "../src/file/selectionFilter.ts";

async function fixture(t: TestContext, timeoutMs = 3000) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-selection-filter-"));
  const workspaceRoot = join(root, ('Unicode ' + String.fromCodePoint(0x6587) + ' "project" '));
  await mkdir(workspaceRoot);
  const path = join(workspaceRoot, '$(touch should-not-exist); "input".txt ');
  await writeFile(path, "Original file\r\n");
  const runner = createSelectionFilterRunner(createWorkspaceTextFileEditor(), { timeoutMs });
  t.after(async () => {
    await runner.disposeAllAndWait();
    await rm(root, { recursive: true, force: true });
  });
  const request = (command = "cat", input = "selection\n"): SelectionFilterRequest => ({
    runId: randomUUID(),
    cancellationKey: randomUUID(),
    workspaceRoot,
    path,
    command,
    input,
  });
  return { root, workspaceRoot, path, runner, request };
}

async function waitForFile(path: string): Promise<string> {
  for (let i = 0; i < 80; i++) {
    const content = await readFile(path, "utf8").catch(() => "");
    if (content) return content;
    await delay(25);
  }
  throw new Error("Child did not report its PID");
}

async function waitForGone(pid: number) {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await delay(50);
  }
  assert.fail(`Owned child ${pid} survived cleanup`);
}

test("stdin is literal, UTF-8 and trailing newlines survive; shell-looking spaced filenames stay unchanged", async (t) => {
  const f = await fixture(t);
  const input = ('\uFEFF' + String.fromCodePoint(0x96ea) + ' $(touch should-not-exist) "quote"; $HOME\r\n\n');
  const request = f.request("cat", input);
  const result = await f.runner.run(request);
  assert.deepEqual(result, { status: "succeeded", stdout: input, stderr: "", exitCode: 0 });
  assert.equal(await readFile(f.path, "utf8"), "Original file\r\n");
  assert.equal(
    await readFile(join(f.workspaceRoot, "should-not-exist"), "utf8").catch(() => null),
    null,
  );
  assert.deepEqual(
    await f.runner.run(request),
    result,
    "matching retries return the admitted result",
  );
  assert.equal((await f.runner.run({ ...request, input: "changed" })).status, "refused");
  assert.deepEqual(await f.runner.run(f.request("pwd", "")), {
    status: "succeeded",
    stdout: `${await realpath(f.workspaceRoot)}\n`,
    stderr: "",
    exitCode: 0,
  });
});

test("completed result retention expires without another request and Host shutdown clears it", async (t) => {
  const f = await fixture(t);
  const runner = createSelectionFilterRunner(createWorkspaceTextFileEditor(), { retentionMs: 50 });
  t.after(() => runner.disposeAllAndWait());
  const request = f.request("cat");
  const originalTimer = globalThis.setTimeout;
  let eviction: (() => void) | undefined;
  globalThis.setTimeout = ((
    callback: (...args: unknown[]) => void,
    delayMs: number,
    ...args: unknown[]
  ) => {
    if (delayMs === 50) eviction = () => callback(...args);
    return originalTimer(callback, delayMs, ...args);
  }) as typeof setTimeout;
  try {
    assert.equal((await runner.run(request)).status, "succeeded");
  } finally {
    globalThis.setTimeout = originalTimer;
  }
  assert.ok(eviction, "completion must install a passive eviction timer");
  assert.equal((await runner.run({ ...request, input: "collision" })).status, "refused");
  eviction();
  assert.equal(
    (await runner.run({ ...request, input: "new admission after eviction" })).status,
    "succeeded",
  );
  await runner.disposeAllAndWait();
  assert.equal((await runner.run(f.request())).status, "refused");
});

test("nonzero exit, invalid UTF-8, NUL and bounded output never produce a replaceable result", async (t) => {
  const f = await fixture(t);
  const failed = await f.runner.run(f.request("printf partial; printf explanation >&2; exit 7"));
  assert.deepEqual(failed, {
    status: "failed",
    message: "The command exited with 7. The selection was kept.",
    stderr: "explanation",
    exitCode: 7,
  });
  for (const command of ["printf '\\377'", "printf '\\000'"])
    assert.equal((await f.runner.run(f.request(command))).status, "failed");
  assert.equal((await f.runner.run(f.request("yes x | head -c 2200000"))).status, "failed");
  assert.equal((await f.runner.run(f.request("yes x | head -c 70000 >&2"))).status, "failed");
  assert.equal(
    (await f.runner.run(f.request("cat", "x".repeat(SELECTION_FILTER_MAX_BYTES + 1)))).status,
    "refused",
  );
  assert.deepEqual(await f.runner.run(f.request("printf ''")), {
    status: "succeeded",
    stdout: "",
    stderr: "",
    exitCode: 0,
  });
});

test("file containment rejects symlink escape, .git, missing and binary targets", async (t) => {
  const f = await fixture(t);
  const outside = join(f.root, "outside.txt");
  await writeFile(outside, "outside");
  const link = join(f.workspaceRoot, "link.txt");
  await symlink(outside, link);
  await mkdir(join(f.workspaceRoot, ".git"));
  const git = join(f.workspaceRoot, ".git/config");
  await writeFile(git, "git");
  const binary = join(f.workspaceRoot, "binary");
  await writeFile(binary, Buffer.from([0]));
  for (const path of [outside, link, git, binary, join(f.workspaceRoot, "missing")])
    assert.equal((await f.runner.run({ ...f.request(), path })).status, "refused");
});

test("cancellation is scoped to run capability and canonical Host identity and terminates descendants", async (t) => {
  const f = await fixture(t, 10_000);
  const request = {
    ...f.request("sleep 30 & echo $! > child.pid; wait"),
    workspaceIdentity: " remote:ssh:first:/same ",
  };
  const running = f.runner.run(request);
  const child = Number(await waitForFile(join(f.workspaceRoot, "child.pid")));
  const owner = {
    runId: request.runId,
    cancellationKey: request.cancellationKey,
    workspaceRoot: request.workspaceRoot,
    workspaceIdentity: "remote:ssh:first:/same",
  };
  assert.deepEqual(
    await f.runner.cancel({ ...owner, workspaceIdentity: "remote:ssh:second:/same" }),
    { cancelled: false },
  );
  assert.deepEqual(await f.runner.cancel({ ...owner, cancellationKey: randomUUID() }), {
    cancelled: false,
  });
  assert.deepEqual(await f.runner.cancel(owner), { cancelled: true });
  assert.equal((await running).status, "cancelled");
  await waitForGone(child);
});

test("deadline stops the owned command; normal leader exit also cleans redirected background children", async (t) => {
  const f = await fixture(t, 200);
  assert.equal((await f.runner.run(f.request("sleep 30"))).status, "timed-out");
  const result = await f.runner.run(
    f.request("sleep 30 </dev/null >/dev/null 2>&1 & echo $! > background.pid; printf done"),
  );
  assert.equal(result.status, "succeeded");
  await waitForGone(Number(await waitForFile(join(f.workspaceRoot, "background.pid"))));
});

test("cancel during admission prevents spawning and four admitted runs bound concurrency", async (t) => {
  const f = await fixture(t);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const editor = createWorkspaceTextFileEditor();
  const runner = createSelectionFilterRunner({
    ...editor,
    read: async (request) => {
      await gate;
      return editor.read(request);
    },
  });
  const requests = Array.from({ length: 4 }, () => f.request("touch should-not-run"));
  const results = requests.map((request) => runner.run(request));
  assert.equal((await runner.run(f.request())).status, "refused");
  for (const { runId, cancellationKey, workspaceRoot } of requests)
    assert.deepEqual(await runner.cancel({ runId, cancellationKey, workspaceRoot }), {
      cancelled: true,
    });
  release();
  assert.ok((await Promise.all(results)).every((result) => result.status === "cancelled"));
  await runner.disposeAllAndWait();
  assert.equal(
    await readFile(join(f.workspaceRoot, "should-not-run"), "utf8").catch(() => null),
    null,
  );
});
