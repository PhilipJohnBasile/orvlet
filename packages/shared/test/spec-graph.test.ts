// Living spec graph core (specs/spec-graph.md). Run with: pnpm exec tsx --test packages/shared/test/spec-graph.test.ts
// Parse, graph, query and validate cases are adapted from the upstream core tests (Apache-2.0,
// Copyright 2026 JetBrains s.r.o.; modified by Orvlet contributors, 2026) to node:test.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildGraph,
  checkSpecPath,
  firstHeading,
  graphSlice,
  grepSpecs,
  implicitSpecId,
  isImplicitCandidate,
  isSpec,
  markdownLinkTargets,
  parseFile,
  resolveRelativeLink,
  serializeFrontmatter,
  SpecIndex,
  updateFrontmatterText,
  validateGraph,
  type SpecFileSystem,
} from "../src/spec-graph/index.js";

test("parseFile splits frontmatter from body", () => {
  const { frontmatter, body } = parseFile("---\nid: foo\ntype: module-design\ntitle: Foo\ndepends-on: [a, b]\ntags: [x]\n---\n\n## Body\ntext\n");
  assert.deepEqual(frontmatter, { id: "foo", type: "module-design", title: "Foo", "depends-on": ["a", "b"], tags: ["x"] });
  assert.equal(body, "\n## Body\ntext\n");
});

test("parseFile handles block lists, malformed YAML, missing fences and CRLF", () => {
  assert.deepEqual(parseFile("---\nid: m\ntype: t\ndepends-on:\n  - a\n  - b\n---\nbody\n").frontmatter?.["depends-on"], ["a", "b"]);
  const bad = parseFile("---\nid: m\n  bad: : indent\n\t- x\n---\nbody\n");
  assert.equal(bad.frontmatter, null);
  assert.match(bad.body, /body/u);
  assert.equal(parseFile("# Just prose\nno fence").frontmatter, null);
  assert.deepEqual(parseFile("---\r\nid: my-spec\r\ntype: t\r\ntags: [a, b]\r\n---\r\nbody\r\n").frontmatter, { id: "my-spec", type: "t", tags: ["a", "b"] });
});

test("isSpec requires id and type", () => {
  assert.equal(isSpec({ id: "a", type: "t" }), true);
  assert.equal(isSpec({ id: "a" }), false);
  assert.equal(isSpec(null), false);
});

test("serializeFrontmatter orders keys, inlines arrays, drops empties and round-trips", () => {
  assert.equal(
    serializeFrontmatter({ id: "foo", type: "t", title: "T", "depends-on": [], covers: ["c"], tags: ["x", "y"] }),
    "---\nid: foo\ntype: t\ntitle: T\ncovers: [c]\ntags: [x, y]\n---\n",
  );
  const fm = { id: "x", type: "t", title: "T", tags: ["hello, world", "b"] };
  assert.deepEqual(parseFile(`${serializeFrontmatter(fm)}\nbody`).frontmatter, fm);
});

test("updateFrontmatterText keeps comments and unknown fields and leaves the body byte-identical", () => {
  const body = "# Body\nplain line\r\nanother\n";
  const file = `---\nid: a # the slug\ntype: t\n# note\nowner:\n  name: bob\ntags: [x, y]\n---\n${body}`;
  const res = updateFrontmatterText(file, { addList: { tags: ["z"] }, set: { status: "active" } });
  assert.ok("content" in res);
  assert.ok(res.content.endsWith(body));
  assert.match(res.content, /# the slug/u);
  assert.match(res.content, /# note/u);
  assert.match(res.content, /name: bob/u);
  assert.match(res.content, /tags: \[x, y, z\]/u);
  assert.equal(parseFile(res.content).frontmatter?.status, "active");
});

test("updateFrontmatterText keeps CRLF frontmatter and a BOM, and never un-specs a file", () => {
  const crlf = updateFrontmatterText("---\r\nid: a\r\ntype: t\r\ntitle: T\r\n---\r\nbody line\r\n", { set: { title: "T2" } });
  assert.ok("content" in crlf);
  assert.match(crlf.content, /title: T2/u);
  assert.equal(/(?<!\r)\n/u.test(crlf.content), false);
  const bom = updateFrontmatterText("\ufeff---\nid: a\ntype: t\ntitle: T\n---\nbody\n", { set: { title: "T2" } });
  assert.ok("content" in bom && bom.content.startsWith("\ufeff"));
  const file = "---\nid: a\ntype: t\ntitle: T\n---\nbody\n";
  assert.ok("error" in updateFrontmatterText(file, { set: { id: "b" } }));
  assert.ok("error" in updateFrontmatterText(file, { set: { type: "" } }));
  assert.ok("error" in updateFrontmatterText(file, { remove: ["id"] }));
  assert.ok("error" in updateFrontmatterText(file, { set: { tags: "a, b" } }));
  assert.ok("error" in updateFrontmatterText("# no frontmatter\n", { set: { title: "x" } }));
});

const entries = [
  { path: "root/SPEC.md", frontmatter: { id: "root", type: "architecture-design", title: "Root" } },
  { path: "a/SPEC.md", frontmatter: { id: "a", type: "module-design", title: "A", parent: "root", "depends-on": ["b"] } },
  { path: "b/SPEC.md", frontmatter: { id: "b", type: "module-design", title: "B", parent: "root" } },
];

test("buildGraph derives edges and records duplicate ids with the first file winning", () => {
  const g = buildGraph(entries);
  assert.equal(g.nodes.size, 3);
  assert.deepEqual(g.forward["depends-on"].get("a"), ["b"]);
  assert.deepEqual(g.reverse.parent.get("root"), ["a", "b"]);
  const dup = buildGraph([...entries, { path: "c/SPEC.md", frontmatter: { id: "a", type: "t" } }]);
  assert.equal(dup.nodes.get("a")?.path, "a/SPEC.md");
  assert.deepEqual(dup.duplicateIds.get("a"), ["a/SPEC.md", "c/SPEC.md"]);
});

test("graphSlice walks subtree, ancestors and neighbors", () => {
  const g = buildGraph(entries);
  assert.deepEqual(graphSlice(g, { root: "root", direction: "subtree", depth: 2 }).nodes.map((n) => n.id).sort(), ["a", "b", "root"]);
  assert.deepEqual(graphSlice(g, { root: "a", direction: "ancestors", depth: 3 }).nodes.map((n) => n.id).sort(), ["a", "root"]);
  const neighbors = graphSlice(g, { root: "b", direction: "neighbors", depth: 1, edge: "depends-on" });
  assert.deepEqual(neighbors.nodes.map((n) => n.id).sort(), ["a", "b"]);
});

test("grepSpecs applies metadata filters, the limit and CRLF handling", () => {
  const found = grepSpecs(
    [
      { path: "a.md", content: "alpha\r\nbeta\r\nalpha two", frontmatter: { id: "a", type: "t", tags: ["x"] } },
      { path: "b.md", content: "alpha", frontmatter: { id: "b", type: "u" } },
    ],
    { pattern: "^alpha$", regex: true, type: "t" },
  );
  assert.deepEqual(found.matches.map((m) => `${m.path}:${m.line}`), ["a.md:1"]);
  const limited = grepSpecs([{ path: "a.md", content: "x\nx\nx", frontmatter: { id: "a", type: "t" } }], { pattern: "x", limit: 2 });
  assert.equal(limited.matches.length, 2);
  assert.equal(limited.truncated, true);
});

test("validateGraph flags dangling links, duplicate ids and parent cycles", () => {
  const report = validateGraph(
    buildGraph([
      { path: "x.md", frontmatter: { id: "x", type: "t", parent: "y", references: ["ghost"] } },
      { path: "y.md", frontmatter: { id: "y", type: "t", parent: "x" } },
      { path: "z.md", frontmatter: { id: "x", type: "t" } },
    ]),
  );
  assert.deepEqual(report.danglingLinks.map((d) => `${d.from}:${d.kind}:${d.target}`), ["x:references:ghost"]);
  assert.equal(report.duplicateIds.length, 1);
  assert.equal(report.parentCycles.length, 1);
  assert.deepEqual([...(report.parentCycles[0]?.ids ?? [])].sort(), ["x", "y"]);
});

test("implicit node helpers derive ids, titles and relative links", () => {
  assert.equal(isImplicitCandidate("specs/a/b.md"), true);
  assert.equal(isImplicitCandidate("packages/x/SPEC.md"), true);
  assert.equal(isImplicitCandidate("docs/readme.md"), false);
  assert.equal(implicitSpecId("specs/auto-commit.md"), "auto-commit");
  assert.equal(implicitSpecId("packages/x/SPEC.md"), "packages/x/SPEC");
  assert.equal(firstHeading("intro\n```\n# not a heading\n```\n# Real title #\n"), "Real title");
  assert.deepEqual(markdownLinkTargets("[a](b.md#x) [c](https://e.com/f.md) [d](../g.md \"t\") [e](h.txt) [f](#top)"), ["b.md", "../g.md"]);
  assert.equal(resolveRelativeLink("specs/a.md", "../docs/x.md"), "docs/x.md");
  assert.equal(resolveRelativeLink("specs/a.md", "../../x.md"), undefined);
});

test("checkSpecPath accepts root-relative markdown paths and refuses everything else", () => {
  assert.deepEqual(checkSpecPath("./specs/a.md"), { rel: "specs/a.md" });
  for (const bad of ["", "/abs.md", "C:\\x.md", "../x.md", "specs/../../x.md", "a.txt", "node_modules/x/a.md", "specs/a:stream.md"]) {
    assert.ok("error" in checkSpecPath(bad), bad);
  }
});

function memoryFs(files: Map<string, { text: string; mtimeMs: number }>, reads: string[] = []): SpecFileSystem {
  const dirs = (path: string) => {
    const prefix = path.endsWith("/") ? path : `${path}/`;
    const names = new Map<string, "file" | "directory">();
    for (const file of files.keys()) {
      if (!file.startsWith(prefix)) continue;
      const rest = file.slice(prefix.length).split("/");
      names.set(rest[0] as string, rest.length > 1 ? "directory" : "file");
    }
    return names;
  };
  return {
    async listDirectory(path) {
      const names = dirs(path);
      return names.size === 0 ? null : [...names].map(([name, kind]) => ({ name, kind }));
    },
    async stat(path) {
      const file = files.get(path);
      return file ? { mtimeMs: file.mtimeMs, sizeBytes: file.text.length } : null;
    },
    async readText(path) {
      reads.push(path);
      const file = files.get(path);
      if (!file) throw new Error("missing");
      return file.text;
    },
  };
}

test("SpecIndex indexes explicit and implicit specs, skips ignored directories and caches reads", async () => {
  const reads: string[] = [];
  const files = new Map([
    ["/r/docs/root.md", { text: "---\nid: root\ntype: architecture-design\ntitle: Root\n---\nbody\n", mtimeMs: 1 }],
    ["/r/docs/child.md", { text: "---\nid: child\ntype: module-design\ntitle: Child\nparent: root\nreferences: [auto-commit]\n---\nbody\n", mtimeMs: 1 }],
    ["/r/docs/plain.md", { text: "# Plain\nno frontmatter, not a spec\n", mtimeMs: 1 }],
    ["/r/specs/auto-commit.md", { text: "# Auto commit\nSee [sync](./sync.md#top) and [web](https://x.test/a.md).\n", mtimeMs: 1 }],
    ["/r/specs/sync.md", { text: "# Sync\n", mtimeMs: 1 }],
    ["/r/packages/x/SPEC.md", { text: "# X package\n[auto](../../specs/auto-commit.md)", mtimeMs: 1 }],
    ["/r/node_modules/p/specs/n.md", { text: "# Ignored\n", mtimeMs: 1 }],
  ]);
  const index = new SpecIndex("/r", memoryFs(files, reads));
  const graph = await index.graph();
  assert.deepEqual([...graph.nodes.keys()].sort(), ["auto-commit", "child", "packages/x/SPEC", "root", "sync"]);
  assert.equal(graph.nodes.get("auto-commit")?.implicit, true);
  assert.equal(graph.nodes.get("auto-commit")?.title, "Auto commit");
  assert.equal(graph.nodes.get("root")?.implicit, false);
  assert.deepEqual(graph.forward.references.get("auto-commit"), ["sync"]);
  assert.deepEqual(graph.forward.references.get("packages/x/SPEC"), ["auto-commit"]);
  assert.deepEqual(validateGraph(graph), { danglingLinks: [], duplicateIds: [], parentCycles: [] });
  const firstReads = reads.length;
  await index.graph();
  assert.equal(reads.length, firstReads, "unchanged files are not read again");
  files.set("/r/specs/sync.md", { text: "# Sync v2\n", mtimeMs: 2 });
  assert.equal((await index.graph()).nodes.get("sync")?.title, "Sync v2");
  files.delete("/r/specs/sync.md");
  assert.equal((await index.graph()).nodes.has("sync"), false);
});

test("an explicit id wins over the implicit id of a specs file", async () => {
  const files = new Map([
    ["/r/docs/a.md", { text: "---\nid: sync\ntype: t\ntitle: Explicit\n---\n", mtimeMs: 1 }],
    ["/r/specs/sync.md", { text: "# Implicit\n", mtimeMs: 1 }],
  ]);
  const graph = await new SpecIndex("/r", memoryFs(files)).graph();
  assert.equal(graph.nodes.get("sync")?.title, "Explicit");
  assert.equal(validateGraph(graph).duplicateIds.length, 0);
});

test("contentEntries reads only the files that pass the metadata filters", async () => {
  const reads: string[] = [];
  const files = new Map([
    ["/r/docs/a.md", { text: "---\nid: a\ntype: module-design\n---\nhello", mtimeMs: 1 }],
    ["/r/docs/b.md", { text: "---\nid: b\ntype: task-spec\n---\nhello", mtimeMs: 1 }],
  ]);
  const index = new SpecIndex("/r", memoryFs(files, reads));
  await index.graph();
  reads.length = 0;
  const result = await index.contentEntries({ type: "task-spec" });
  assert.deepEqual(result.map((e) => e.path), ["docs/b.md"]);
  assert.deepEqual(reads, ["/r/docs/b.md"]);
});
