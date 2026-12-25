import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  appendDesignRevision,
  appendShareRevision,
  buildShareRecord,
  cleanShareAuthor,
  createDesignShareBundle,
  designShareBundlePaths,
  parseShareLog,
  parseShareRecord,
  recordSharedDesignRevision,
  recordAgentRevisionIfChanged,
  importDesignBundle,
  DESIGN_SHARE_ADVISORY,
} from "../src/design-canvas/designShare.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function fakePort(initial: Record<string, string>) {
  const files = new Map(Object.entries(initial));
  const port = {
    async readWorkspaceTextFile({ path }: { workspaceRoot: string; path: string }) {
      const content = files.get(path);
      return content === undefined ? { status: "missing" as const, message: "missing" } : { status: "ok" as const, content, version: { sha256: sha(content) } };
    },
    async writeWorkspaceTextFile({ path, content, expectedSha256 }: { workspaceRoot: string; path: string; content: string; expectedSha256: string }) {
      const current = files.get(path);
      if (current === undefined || sha(current) !== expectedSha256) return { status: "conflict" };
      files.set(path, content);
      return { status: "saved" };
    },
    async exportWorkspaceTextFile({ path, targetPath, expectedSha256, expectedTargetSha256 }: { workspaceRoot: string; path: string; targetPath: string; expectedSha256: string; expectedTargetSha256: string | null }) {
      const source = files.get(path);
      if (source === undefined || sha(source) !== expectedSha256) return { status: "conflict", message: "source" };
      if ((expectedTargetSha256 === null) !== !files.has(targetPath)) return { status: "conflict", message: "target" };
      files.set(targetPath, source);
      return { status: "exported" };
    },
  };
  return { files, port };
}

const DESIGN = "/ws/design/prototype-1.html";
const PAGE = "<!doctype html><title>x</title><h1>Hi</h1>";

test("bundle paths sit next to the design as hidden files", () => {
  assert.deepEqual(designShareBundlePaths(DESIGN), { html: "/ws/design/.share-prototype-1.html", json: "/ws/design/.share-prototype-1.json", log: "/ws/design/.share-log.json" });
});

test("author names are cleaned and default", () => {
  assert.equal(cleanShareAuthor("  Ann\n  Lee "), "Ann Lee");
  assert.equal(cleanShareAuthor("   "), "me");
});

test("the share record keeps creation time and revisions when re-shared", () => {
  const first = buildShareRecord({ previous: null, access: "view", author: "Ann", design: "p.html", now: "2026-01-01T00:00:00.000Z", sha256: "a" });
  const second = buildShareRecord({ previous: first, access: "edit", author: "Bo", design: "p.html", now: "2026-01-02T00:00:00.000Z", sha256: "b" });
  assert.equal(second.createdAt, first.createdAt);
  assert.equal(second.author, "Ann");
  assert.equal(second.access, "edit");
  assert.deepEqual(second.revisions.map((r) => r.author), ["Ann", "Bo"]);
  assert.match(second.advisory, /advisory/u);
  assert.equal(parseShareRecord("{oops"), null);
  assert.equal(parseShareRecord(JSON.stringify({ ...second, access: "admin" })), null);
  assert.deepEqual(parseShareRecord(JSON.stringify(second))?.revisions.length, 2);
});

test("the revision log is capped and ignores malformed entries", () => {
  let log = parseShareLog(JSON.stringify({ revisions: [{ at: "t", author: "a", kind: "k" }, { nope: 1 }, "x"] }));
  assert.equal(log.length, 1);
  for (let i = 0; i < 250; i += 1) log = appendShareRevision(log, { at: String(i), author: "u", kind: "k" });
  assert.equal(log.length, 200);
  assert.equal(log.at(-1)?.at, "249");
  assert.deepEqual(parseShareLog(null), []);
});

test("writing a bundle creates the standalone html, share.json and the log through guarded writes", async () => {
  const { files, port } = fakePort({ [DESIGN]: PAGE });
  const result = await createDesignShareBundle(port, { workspaceRoot: "/ws", designPath: DESIGN, access: "comment", author: "Ann", now: new Date("2026-01-01T00:00:00Z") });
  assert.equal(result.ok, true);
  assert.equal(files.get("/ws/design/.share-prototype-1.html"), PAGE);
  const record = parseShareRecord(files.get("/ws/design/.share-prototype-1.json") ?? null);
  assert.equal(record?.access, "comment");
  assert.equal(record?.author, "Ann");
  assert.equal(record?.createdAt, "2026-01-01T00:00:00.000Z");
  assert.equal(record?.advisory, DESIGN_SHARE_ADVISORY);
  assert.deepEqual(parseShareLog(files.get("/ws/design/.share-log.json") ?? null).map((r) => r.kind), ["share-comment"]);
  assert.equal(files.get(DESIGN), PAGE, "the design is untouched");
});

test("a page with remote resources is not shared and nothing is written", async () => {
  const { files, port } = fakePort({ [DESIGN]: '<img src="https://x.test/a.png">' });
  const result = await createDesignShareBundle(port, { workspaceRoot: "/ws", designPath: DESIGN, access: "view", author: "A" });
  assert.equal(result.ok, false);
  assert.equal(files.size, 1);
});

test("sharing again updates the same files; app edits are logged only for shared designs", async () => {
  const { files, port } = fakePort({ [DESIGN]: PAGE });
  await recordSharedDesignRevision(port, "/ws", DESIGN, "direct-edit");
  assert.equal(files.has("/ws/design/.share-log.json"), false, "an unshared design gets no log");
  await createDesignShareBundle(port, { workspaceRoot: "/ws", designPath: DESIGN, access: "view", author: "Ann" });
  files.set(DESIGN, `${PAGE}<p>more</p>`);
  await recordSharedDesignRevision(port, "/ws", DESIGN, "direct-edit");
  await createDesignShareBundle(port, { workspaceRoot: "/ws", designPath: DESIGN, access: "edit", author: "Bo" });
  const log = parseShareLog(files.get("/ws/design/.share-log.json") ?? null);
  assert.deepEqual(log.map((r) => r.kind), ["share-view", "direct-edit", "share-edit"]);
  assert.equal(log[1]?.author, "Ann");
  assert.equal(parseShareRecord(files.get("/ws/design/.share-prototype-1.json") ?? null)?.access, "edit");
  assert.equal(files.get("/ws/design/.share-prototype-1.html"), `${PAGE}<p>more</p>`);
});

test("a missing design reports an error and never throws", async () => {
  const { port } = fakePort({});
  assert.equal((await createDesignShareBundle(port, { workspaceRoot: "/ws", designPath: DESIGN, access: "view", author: "A" })).ok, false);
  assert.match((await appendDesignRevision(port, { workspaceRoot: "/ws", designPath: DESIGN, author: "A", kind: "x" })) ?? "", /could not be read/u);
});

test("agent revisions are logged only when the hash changed and the app did not write it", async () => {
  const D2 = "/ws2/design/prototype-9.html";
  const { files, port } = fakePort({ [D2]: PAGE });
  await createDesignShareBundle(port, { workspaceRoot: "/ws2", designPath: D2, access: "edit", author: "Ann" });
  const count = () => JSON.parse(files.get("/ws2/design/.share-log.json") ?? "{}").revisions.length as number;
  const before = count();
  assert.equal(await recordAgentRevisionIfChanged(port, "/ws2", D2), false); // baseline
  files.set(D2, `${PAGE}<p>agent</p>`);
  assert.equal(await recordAgentRevisionIfChanged(port, "/ws2", D2), true);
  assert.equal(count(), before + 1);
  const last = JSON.parse(files.get("/ws2/design/.share-log.json") ?? "{}").revisions.at(-1);
  assert.equal(last.author, "agent");
  assert.equal(await recordAgentRevisionIfChanged(port, "/ws2", D2), false); // unchanged
  files.set(D2, `${PAGE}<p>user</p>`); // an app edit
  await recordSharedDesignRevision(port, "/ws2", D2, "direct-edit");
  assert.equal(await recordAgentRevisionIfChanged(port, "/ws2", D2), false);
  assert.equal(count(), before + 2);
});

test("importing a bundle creates a prototype from its standalone html", async () => {
  const { files, port } = fakePort({ [DESIGN]: PAGE });
  await createDesignShareBundle(port, { workspaceRoot: "/ws", designPath: DESIGN, access: "comment", author: "Ann" });
  files.set("/ws/design/prototype-2.html", "<p>starter</p>");
  const ok = await importDesignBundle(port, { workspaceRoot: "/ws", bundlePath: "/ws/design/.share-prototype-1.html", createTarget: async () => "design/prototype-2.html" });
  assert.deepEqual(ok.ok && ok.access, "comment");
  assert.match(files.get("/ws/design/prototype-2.html") ?? "", /Hi/);
  const outside = await importDesignBundle(port, { workspaceRoot: "/ws", bundlePath: "/elsewhere/x.html", createTarget: async () => "design/prototype-3.html" });
  assert.equal(outside.ok, false);
  files.set("/ws/design/bad.html", '<link rel="stylesheet" href="https://x.test/a.css">');
  const bad = await importDesignBundle(port, { workspaceRoot: "/ws", bundlePath: "/ws/design/bad.html", createTarget: async () => { throw new Error("must not create"); } });
  assert.equal(bad.ok, false);
});
