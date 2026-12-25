// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/repoWikiArchitectureGroundingRow1619.test.ts
// Row 1619 (specs/repo-wiki.md, "Architecture overview" and "Grounding check"): the overview page
// covers the guide topics with exact `path:line` citations, and model prose is kept only when
// every line it cites and every file it names is on its page.
import assert from "node:assert/strict";
import test from "node:test";
import { generateRepoWiki, REPO_WIKI_ARCHITECTURE_PAGE_ID } from "@orvlet/shared/repo-wiki";
import { checkRepoWikiProseGrounding, isRepoWikiProseGrounded, splitRepoWikiProse } from "@orvlet/shared/repo-wiki-grounding";
import { generateRepoWikiProse, type RepoWikiProseModelPort } from "../src/repo-wiki/repoWikiProse.ts";

const FILES = [
  { path: "README.md", text: "Intro\n# Sample App\nMore.\n" },
  { path: "package.json", text: '{\n  "name": "sample-app",\n  "description": "A sample",\n  "main": "src/main.ts"\n}\n' },
  { path: "src/main.ts", text: 'import { app } from "electron";\napp.whenReady().then(start);\n' },
  { path: "src/worker.ts", text: 'import { spawn } from "node:child_process";\nexport function run() {\n  return spawn("ls", []);\n}\n' },
  { path: "src/store.ts", text: 'import { writeFile } from "node:fs/promises";\nexport async function save(v: string) {\n  await writeFile("/tmp/x", v);\n}\n' },
  { path: "src/config.ts", text: "export const port = Number(process.env.APP_PORT ?? 3000);\n" },
  { path: "src/plugins.ts", text: "export interface Plugin {\n  name: string;\n}\nexport function registerPlugin(p: Plugin) {}\n" },
  { path: "src/render.ts", text: "export function render(el: HTMLElement, html: string) {\n  // TODO sanitize\n  el.innerHTML = html;\n}\n" },
];

function overview() {
  const page = generateRepoWiki(FILES).pages.find((candidate) => candidate.id === REPO_WIKI_ARCHITECTURE_PAGE_ID);
  assert.ok(page && page.status === "done");
  return page;
}

test("the overview covers every guide topic with exact path:line citations", () => {
  const page = overview();
  for (const heading of ["Project identity", "Main execution paths", "Cross-process and network boundaries", "Data and state flow", "Configuration boundaries", "Extension points", "Risk areas"])
    assert.match(page.body, new RegExp(`## ${heading}`, "u"));
  const cite = (path: string, line: number) => page.citations.some((citation) => citation.path === path && citation.line === line);
  assert.ok(cite("README.md", 2), "README heading");
  assert.ok(cite("package.json", 2), "manifest name");
  assert.ok(cite("package.json", 4), "manifest entry point");
  assert.ok(cite("src/main.ts", 2), "app.whenReady");
  assert.ok(cite("src/worker.ts", 1) || cite("src/worker.ts", 3), "child process");
  assert.ok(cite("src/store.ts", 1) || cite("src/store.ts", 3), "file write");
  assert.ok(cite("src/config.ts", 1), "environment variable");
  assert.ok(cite("src/plugins.ts", 1), "exported interface");
  assert.ok(cite("src/render.ts", 2), "TODO marker");
  for (const citation of page.citations) {
    const file = FILES.find((candidate) => candidate.path === citation.path)!;
    assert.ok(citation.line >= 1 && citation.line <= file.text.split("\n").length, `${citation.path}:${citation.line} exists`);
    assert.ok(page.body.includes(`\`${citation.path}:${citation.line}\``), "every citation is in the body");
  }
});

test("an empty topic says so instead of guessing", () => {
  const page = generateRepoWiki([{ path: "notes.md", text: "plain\n" }]).pages.find((candidate) => candidate.id === REPO_WIKI_ARCHITECTURE_PAGE_ID)!;
  assert.equal(page.citations.length, 0);
  assert.equal((page.body.match(/No match found by the static scan\./gu) ?? []).length, 7);
});

test("grounding: listing citations and page files pass; unknown lines and files fail", () => {
  const page = overview();
  const good = checkRepoWikiProseGrounding("The app starts in `src/main.ts:2` and writes state in src/store.ts:3.", page);
  assert.deepEqual(good, { citations: 2, grounded: 2, ungrounded: [], unknownPaths: [] });
  assert.equal(isRepoWikiProseGrounded(good), true);
  const badLine = checkRepoWikiProseGrounding("It starts at `src/main.ts:40`.", page);
  assert.deepEqual(badLine.ungrounded, ["src/main.ts:40"]);
  const badFile = checkRepoWikiProseGrounding("See `src/missing/thing.ts` for details.", page);
  assert.deepEqual(badFile.unknownPaths, ["src/missing/thing.ts"]);
  assert.equal(isRepoWikiProseGrounded(badFile), false);
});

test("inline citations split into clickable parts", () => {
  assert.deepEqual(splitRepoWikiProse("Starts at `src/main.ts:2`, then src/store.ts:3."), [
    { kind: "text", text: "Starts at " },
    { kind: "citation", citation: { path: "src/main.ts", line: 2 }, text: "src/main.ts:2" },
    { kind: "text", text: ", then " },
    { kind: "citation", citation: { path: "src/store.ts", line: 3 }, text: "src/store.ts:3" },
    { kind: "text", text: "." },
  ]);
});

test("ungrounded model prose is refused and the page keeps its listing; grounded prose stores its counts", async () => {
  const page = overview();
  const replies = ["Execution begins at `src/main.ts:2`; settings come from `src/config.ts:1`.", "The core lives in `src/engine/core.ts:10`."];
  let call = 0;
  const port: RepoWikiProseModelPort = {
    async readSelection() {
      return { providerId: "local-fixture", modelId: "m" } as never;
    },
    async generateText(params) {
      return { text: replies[call++]!, selection: params.selection };
    },
  };
  const grounded = await generateRepoWikiProse({ pages: [page], workspacePath: "/repo", modelPort: port, now: () => 1 });
  assert.deepEqual(grounded.pages[0]!.prose?.grounding, { citations: 2, grounded: 2, ungrounded: [], unknownPaths: [] });
  const refused = await generateRepoWikiProse({ pages: [page], workspacePath: "/repo", modelPort: port, now: () => 1 });
  assert.equal(refused.pages[0]!.prose, undefined, "ungrounded prose is not stored");
  assert.equal(refused.summary.outcome, "failed");
  assert.match(refused.summary.detail ?? "", /not grounded in its listing \(src\/engine\/core\.ts:10/u);
});

test("prose that cites no listing line gets one reminder, then is refused; pages without lines get no prose", async () => {
  const page = overview();
  const plain = { id: "docs", title: "docs", status: "done" as const, body: "# docs\n\nFiles (1):\n- `docs/a.md`", citations: [], warnings: [] };
  const prompts: string[] = [];
  let replies = ["An overview with no citation.", "Still no citation."];
  const port: RepoWikiProseModelPort = {
    async readSelection() {
      return { providerId: "local", modelId: "m" };
    },
    async generateText(params) {
      prompts.push(params.prompt);
      return { text: replies[prompts.length - 1] ?? "", selection: params.selection };
    },
  };
  const refused = await generateRepoWikiProse({ pages: [page, plain], workspacePath: "/tmp/repo", modelPort: port, now: () => 1 });
  assert.equal(prompts.length, 2, "one request plus one reminder; the page without lines is not asked");
  assert.match(prompts[1]!, /cited no line/u);
  assert.equal(refused.pages.find((candidate) => candidate.id === page.id)?.prose, undefined);
  assert.equal(refused.pages.find((candidate) => candidate.id === "docs")?.prose, undefined);

  const cite = `${page.citations[0]!.path}:${page.citations[0]!.line}`;
  prompts.length = 0;
  replies = ["No citation yet.", `Now grounded, see \`${cite}\`.`];
  const kept = await generateRepoWikiProse({ pages: [page], workspacePath: "/tmp/repo", modelPort: port, now: () => 1 });
  assert.equal(prompts.length, 2);
  const grounding = kept.pages[0]!.prose?.grounding;
  assert.equal(grounding?.citations, 1);
  assert.equal(grounding?.grounded, 1);
});
