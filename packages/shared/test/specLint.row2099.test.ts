// Run with: pnpm exec tsx --tsconfig packages/shared/tsconfig.json --test packages/shared/test/specLint.row2099.test.ts
// specs/spec-lint.md (row 2099): the lint rules, the link repair plan and the index wiring.
import assert from "node:assert/strict";
import test from "node:test";
import { SpecIndex, buildGraph, extractWikiLinks, lintSpecEntries, lintSpecIndex, planLinkRepair, planSpecLinkRepair, type SpecFileSystem, type LintEntry } from "../src/spec-graph/index.js";
import { parseFile } from "../src/spec-graph/parse.js";

const spec = (path: string, front: string, body = "Body.\n"): LintEntry => {
  const content = `---\n${front}\n---\n\n${body}`;
  return { path, content, frontmatter: parseFile(content).frontmatter ?? {}, implicit: false };
};
const graphOf = (entries: LintEntry[]) => buildGraph(entries.map((entry) => ({ path: entry.path, frontmatter: entry.frontmatter, implicit: entry.implicit })));

test("wiki links ignore code and accept anchors and labels", () => {
  const body = "See [[a]] and [[b#part]] and [[c|label]].\n`[[inline]]`\n```\n[[fenced]]\n```\n[[d]]\n";
  assert.deepEqual(extractWikiLinks(body), [
    { target: "a", line: 1 }, { target: "b", line: 1 }, { target: "c", line: 1 }, { target: "d", line: 6 },
  ]);
});

test("a clean graph has no findings", () => {
  const entries = [spec("a.md", "id: a\ntype: spec\ntitle: A\nstatus: active", "Links [[b]].\n"), spec("b.md", "id: b\ntype: spec\ntitle: B\nparent: a")];
  assert.deepEqual(lintSpecEntries(entries, graphOf(entries)), []);
});

test("a frontmatter block without the required fields, an unresolved [[link]] and bad shapes are findings", () => {
  const broken: LintEntry = { path: "specs/x.md", content: "---\nid: x\n---\n\n# X\n", frontmatter: { id: "x" }, implicit: true };
  const entries = [
    broken,
    spec("a.md", "id: Bad Id\ntype: spec\ntitle: A\nstatus: wip\ndepends-on: [Bad Id, Bad Id]", "Needs [[missing]].\n"),
  ];
  const findings = lintSpecEntries(entries, graphOf(entries));
  const rules = findings.map((finding) => finding.rule).sort();
  assert.deepEqual(rules, ["duplicate-list-entry", "invalid-id", "missing-frontmatter-field", "self-link", "unknown-status", "unresolved-wiki-link"]);
  const wiki = findings.find((finding) => finding.rule === "unresolved-wiki-link")!;
  assert.equal(wiki.line, 9, "the line is in the whole file");
  assert.match(findings.find((finding) => finding.rule === "missing-frontmatter-field")!.message, /no type, title/);
});

test("frontmatter-less specs are not findings", () => {
  const plain: LintEntry = { path: "specs/p.md", content: "# P\n\nText [[specs-q]]\n", frontmatter: { id: "p", type: "spec" }, implicit: true };
  const other: LintEntry = { path: "specs/q.md", content: "# Q\n", frontmatter: { id: "specs-q", type: "spec" }, implicit: true };
  assert.deepEqual(lintSpecEntries([plain, other], graphOf([plain, other])), []);
});

test("the repair plan lists every inbound link and the edits that fix them", () => {
  const entries = [
    spec("a.md", "id: a\ntype: spec\ntitle: A"),
    spec("b.md", "id: b\ntype: spec\ntitle: B\nparent: a\nreferences: [a, c]"),
    spec("c.md", "id: c\ntype: spec\ntitle: C", "See [[a]] twice: [[a]].\n"),
  ];
  const plan = planLinkRepair(entries, graphOf(entries), "a", "alpha");
  assert.deepEqual(plan.frontmatter.map((item) => [item.path, item.kind]), [["b.md", "parent"], ["b.md", "references"]]);
  assert.deepEqual(plan.frontmatter[0]!.edit, { set: { parent: "alpha" } });
  assert.deepEqual(plan.frontmatter[1]!.edit, { removeList: { references: ["a"] }, addList: { references: ["alpha"] } });
  assert.deepEqual(plan.wiki, [{ path: "c.md", lines: [7, 7] }]);
});

test("the index wiring reads the files of a file system", async () => {
  const files = new Map<string, string>([
    ["specs/a.md", "---\nid: a\ntype: spec\ntitle: A\n---\n\nSee [[ghost]] and [[b]].\n"],
    ["specs/b.md", "---\nid: b\ntype: spec\ntitle: B\nparent: a\n---\n\nB.\n"],
  ]);
  const fs: SpecFileSystem = {
    listDirectory: async (path) => (path === "/r" ? [{ name: "specs", kind: "directory" }] : path === "/r/specs" ? [...files.keys()].map((file) => ({ name: file.slice(6), kind: "file" as const })) : null),
    stat: async (path) => (files.has(path.slice(3)) ? { mtimeMs: 1, sizeBytes: files.get(path.slice(3))!.length } : null),
    readText: async (path) => files.get(path.slice(3)) ?? "",
  };
  const index = new SpecIndex("/r", fs);
  const findings = await lintSpecIndex(index);
  assert.deepEqual(findings.map((finding) => [finding.rule, finding.path]), [["unresolved-wiki-link", "specs/a.md"]]);
  const plan = await planSpecLinkRepair(index, "a", "alpha");
  assert.deepEqual(plan.frontmatter.map((item) => item.path), ["specs/b.md"]);
});

test("array syntax and prose in double brackets are not wiki links", () => {
  assert.deepEqual(extractWikiLinks("calls: [[callerIndex | -1, name]] and [[two words]] and [[]]\n"), []);
});
