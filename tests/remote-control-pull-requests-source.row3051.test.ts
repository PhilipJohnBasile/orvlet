// Run with: pnpm exec tsx --test tests/remote-control-pull-requests-source.row3051.test.ts
// Row 3051: Main's pull request source for the phone (remoteControlPullRequests.ts). It reads only the projects the owner
// allowed for the phone, only local ones, through the GitHub CLI runner it is given; a failing project does not hide the
// others, the diff is cut into pages, and an unknown key or a remote project is not served. Real child process for the
// default runner is covered by the labelled fake `gh` below.
import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRemotePullRequestSource, defaultGhRunner, paginateDiff } from "../packages/desktop/src/main/remoteControl/remoteControlPullRequests.ts";

const projects = [
  { id: "11111111-aaaa", workspace: "/work/app", remote: false, name: "app" },
  { id: "22222222-bbbb", workspace: "/work/broken", remote: false, name: "broken" },
  { id: "33333333-cccc", workspace: "ssh://host/work/x", remote: true, name: "remote" },
];

test("lists the allowed local projects, newest first, and one failing project does not hide the others", async () => {
  const calls: Array<{ cwd: string; args: string[] }> = [];
  const warnings: string[] = [];
  const source = createRemotePullRequestSource({
    allowlist: () => projects,
    warn: (message) => warnings.push(message),
    runGh: async (cwd, args) => {
      calls.push({ cwd, args });
      if (cwd === "/work/broken") throw new Error("gh: not logged in");
      return JSON.stringify([
        { number: 3, title: "Older", state: "OPEN", author: { login: "ann" }, updatedAt: "2026-11-01T00:00:00Z" },
        { number: 9, title: "Newer", state: "OPEN", author: { login: "bo" }, updatedAt: "2026-11-04T00:00:00Z" },
        { number: "x", title: "bad number" },
      ]);
    },
  });
  const list = await source.list();
  assert.deepEqual(list.map((item) => [item.key, item.title, item.state, item.author]), [["11111111-aaaa~9", "Newer", "open", "bo"], ["11111111-aaaa~3", "Older", "open", "ann"]]);
  assert.deepEqual(calls.map((call) => call.cwd), ["/work/app", "/work/broken"], "the remote project is never asked");
  assert.match(warnings[0] ?? "", /broken could not be read/u);
});

test("reads one pull request with files and diff pages; unknown keys, remote projects and bad numbers are not served", async () => {
  const diff = `${"+".repeat(70)}\n`.repeat(200);
  const source = createRemotePullRequestSource({
    allowlist: () => projects,
    runGh: async (_cwd, args) =>
      args[1] === "view"
        ? JSON.stringify({ number: 9, title: "Newer", state: "OPEN", author: { login: "bo" }, updatedAt: "2026-11-04T00:00:00Z", body: "Body text", files: [{ path: "a.ts", additions: 4, deletions: 2 }] })
        : diff,
  });
  const detail = await source.read("11111111-aaaa~9");
  assert.equal(detail?.title, "Newer");
  assert.deepEqual(detail?.files, [{ path: "a.ts", additions: 4, deletions: 2 }]);
  assert.ok((detail?.diffPages.length ?? 0) > 1, "a long diff is cut into pages");
  assert.equal(detail?.diffPages.join("").trimEnd(), diff.trimEnd(), "the pages hold the whole diff");
  assert.equal(await source.read("33333333-cccc~9"), null, "a remote project is not served");
  assert.equal(await source.read("99999999-zzzz~9"), null, "a project that is not allowed is not served");
  assert.equal(await source.read("11111111-aaaa~0"), null);
  assert.equal(await source.read("11111111-aaaa~9; rm"), null);
});

test("a diff longer than the phone keeps says so instead of silently stopping", () => {
  const pages = paginateDiff("+x\n".repeat(200_000));
  assert.equal(pages.length, 41);
  assert.match(pages.at(-1) ?? "", /longer than this phone keeps/u);
});

test("the default runner runs the GitHub CLI as a real child process in the project folder", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-fake-gh-"));
  const script = join(dir, "gh");
  await writeFile(script, '#!/bin/sh\necho "{\\"cwd\\":\\"$(pwd -P)\\",\\"args\\":\\"$*\\"}"\n');
  await chmod(script, 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${dir}:${saved}`;
  try {
    const out = JSON.parse(await defaultGhRunner(dir, ["pr", "list"]));
    assert.match(out.args, /^pr list$/u);
    assert.ok(out.cwd.endsWith(dir.split("/").pop()!));
  } finally {
    process.env.PATH = saved;
  }
});
