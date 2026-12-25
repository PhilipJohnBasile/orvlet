// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/legal-command.row1487.test.ts
// `orvlet legal` (specs/legal-matter-research.md): the BUILT CLI in an isolated HOME with the real
// OLRC USLM Title 17, two Supreme Court opinions and a Ninth Circuit opinion from the Caselaw
// Access Project, a synthetic user document and playbook, and a scripted loopback model.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { CLI_BUNDLE, REPO_ROOT, createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

const FX = join(REPO_ROOT, "tests/fixtures/rescope/legal");

test("legal: matter-scoped authorities, filters, verified drafts, review, export and redline", { skip: !existsSync(CLI_BUNDLE) }, async () => {
  const ids: Record<string, string> = {};
  const model = await startFakeModel(() => ({
    text: JSON.stringify({
      sections: [
        { heading: "The statute", paragraphs: [
          { text: "Section 107 makes the purpose and character of the use the first factor.", citations: [{ passage: ids.s107_1, quote: "the purpose and character of the use" }] },
          { text: "Headnotes are not authority.", citations: [{ passage: ids.headnote, quote: ids.headnoteQuote }] },
        ] },
        { heading: "Parody", paragraphs: [
          { text: "Commercial character is only one element of the inquiry.", citations: [{ passage: ids.campbell3, quote: "a parody’s commercial character is only one element to be weighed" }] },
          { text: "The Court held parody is always fair.", citations: [{ passage: ids.campbell3, quote: "parody is always a fair use as a matter of law" }] },
          { text: "A Ninth Circuit view.", citations: [{ passage: ids.kelly, quote: ids.kellyQuote }] },
        ] },
      ],
      edits: [
        { find: "Because all parody is fair use, no permission is ever needed.", replace: "Parody may be a fair use, decided case by case under the four factors.", rule: "R2", citations: [{ passage: ids.campbell3, quote: "a parody’s commercial character is only one element to be weighed" }] },
        { find: "text that is not in the document", replace: "x", rule: "R2", citations: [{ passage: ids.s107_1, quote: "the purpose and character of the use" }] },
      ],
    }),
  }), { respondToAll: true });
  const home = await createIsolatedHome(model.port, { supportsJsonSchemaOutput: true });
  const run = async (...args: string[]) => {
    const r = await runCli(["legal", ...args], { env: home.env, cwd: home.workspace, timeoutMs: 120_000 });
    return { ...r, json: () => JSON.parse(r.stdout) };
  };
  try {
    const usc = join(home.workspace, "usc17.xml");
    await writeFile(usc, gunzipSync(await readFile(join(FX, "usc17.xml.gz"))));
    assert.equal((await run("matter", "create", "Parody blog")).code, 0);
    assert.equal((await run("matter", "create", "Other matter")).code, 0);
    const title = (await run("import", "Parody blog", usc, "--json")).json();
    assert.equal(title.kind, "uslm");
    assert.equal(title.date, "2026-03-26");
    assert.match(title.licence, /17 U\.S\.C\. § 105/u);
    for (const f of ["campbell.json", "sony.json", "kelly.json"]) assert.equal((await run("import", "Parody blog", join(FX, f))).code, 0, f);
    const policy = join(home.workspace, "blog-policy.md");
    const policyText = await readFile(join(FX, "blog-policy.md"), "utf8");
    await writeFile(policy, policyText);
    const doc = (await run("import", "Parody blog", policy, "--json")).json();
    assert.equal(doc.kind, "document");
    assert.equal((await run("import", "Parody blog", join(FX, "kelly.json"))).code, 1, "the same file twice is refused");

    // Pinpoints and filters.
    const s107 = (await run("search", "Parody blog", "purpose and character of the use commercial nature", "--kind", "statute", "--limit", "3", "--json")).json() as { id: string; citation: string; text: string }[];
    const first = s107.find((p) => p.citation === "17 U.S.C. § 107(1)")!;
    assert.ok(first, JSON.stringify(s107.map((p) => p.citation)));
    ids.s107_1 = first.id;
    const supreme = (await run("search", "Parody blog", "parody commercial character", "--court", "Supreme Court", "--kind", "case", "--limit", "20", "--json")).json() as { id: string; citation: string; court: string; text: string }[];
    assert.ok(supreme.length > 0 && supreme.every((p) => p.court === "Supreme Court of the United States"));
    ids.campbell3 = supreme.find((p) => p.citation === "510 U.S. 569, majority opinion (Justice Souter) ¶3")!.id;
    const ninth = (await run("search", "Parody blog", "commercial", "--court", "Ninth Circuit", "--kind", "case", "--json")).json() as { id: string; date: string; text: string; court: string }[];
    assert.ok(ninth.length > 0 && ninth.every((p) => p.court === "United States Court of Appeals for the Ninth Circuit"));
    ids.kelly = ninth[0]!.id;
    ids.kellyQuote = ninth[0]!.text.slice(0, 40);
    const dated = (await run("search", "Parody blog", "commercial", "--kind", "case", "--from", "1990-01-01", "--to", "1999-12-31", "--json")).json() as { date: string }[];
    assert.ok(dated.length > 0 && dated.every((p) => p.date >= "1990-01-01" && p.date <= "1999-12-31"));
    const headnotes = (await run("passage", "Parody blog", "x")).code;
    assert.equal(headnotes, 1);
    const matter = JSON.parse(await readFile(join(home.home, ".orvlet", "cli", "legal", "matters", (await run("matter", "list", "--json")).json().find((m: { name: string }) => m.name === "Parody blog").id, "matter.json"), "utf8"));
    const head = matter.passages.find((p: { kind: string }) => p.kind === "headnote");
    ids.headnote = head.id;
    ids.headnoteQuote = head.text.slice(0, 30);
    assert.equal((await run("search", "Other matter", "fair use")).stdout.trim(), "No passage matches.", "matters are isolated");

    assert.equal((await run("playbook", "set", "Parody blog", join(FX, "playbook.json"))).code, 0);
    const before = model.requests.length;
    const draft = (await run("draft", "Parody blog", "--question", "May the blog publish commercial parody of song lyrics?", "--model", "fixture/fixture-model", "--document", doc.id, "--court", "Supreme Court", "--json")).json();
    assert.equal(model.requests.length - before, 1);
    const [statute, parody] = draft.sections;
    assert.deepEqual(statute.paragraphs.map((p: { kept: boolean }) => p.kept), [true, false]);
    assert.match(statute.paragraphs[1].reasons.join(), /head matter/u);
    assert.deepEqual(parody.paragraphs.map((p: { kept: boolean }) => p.kept), [true, false, false]);
    assert.match(parody.paragraphs[1].reasons.join(), /quote is not in/u);
    assert.match(parody.paragraphs[2].reasons.join(), /outside this draft's filters/u);
    assert.deepEqual(draft.edits.map((e: { status: string }) => e.status), ["proposed", "withheld"]);
    const sent = JSON.stringify(model.requests.at(-1));
    assert.ok(!sent.includes(ids.kelly), "authorities outside the filters are not sent");
    assert.ok(sent.includes("R2") && sent.includes("Reuse policy"), "playbook and document are sent");

    const memo = join(home.workspace, "memo.md");
    const early = await run("export", "Parody blog", draft.id, "--out", memo);
    assert.equal(early.code, 3);
    assert.match(early.stderr, /Review every section/u);
    assert.equal((await run("review", "Parody blog", draft.id, "--section", "1", "--approve")).code, 0);
    assert.equal((await run("review", "Parody blog", draft.id, "--section", "2", "--approve")).code, 0);
    assert.equal((await run("review", "Parody blog", draft.id, "--edit", "e2", "--approve")).code, 3, "a withheld edit cannot be approved");
    assert.equal((await run("review", "Parody blog", draft.id, "--edit", "e1", "--approve")).code, 0);
    assert.equal((await run("export", "Parody blog", draft.id, "--out", memo)).code, 0);
    const memoText = await readFile(memo, "utf8");
    assert.match(memoText, /Draft prepared for attorney review\. Not legal advice\. Nothing was filed or sent\./u);
    assert.ok(memoText.includes("17 U.S.C. § 107(1): “the purpose and character of the use”"));
    assert.ok(memoText.includes("510 U.S. 569, majority opinion (Justice Souter) ¶3"));
    assert.match(memoText, /## Withheld/u);
    assert.ok(!/always fair\. \[/u.test(memoText), "a withheld paragraph is not in the body");

    const red = join(home.workspace, "redline.md");
    assert.equal((await run("redline", "Parody blog", draft.id, "--out", red)).code, 0);
    const redText = await readFile(red, "utf8");
    assert.ok(redText.includes("~~in full~~ **only to the extent the parody needs**"));
    assert.ok(redText.includes("~~Because all parody is fair use, no permission is ever needed.~~ **Parody may be a fair use"));
    assert.match(redText, /playbook R1/u);
    assert.match(redText, /e1, rule R2; 510 U\.S\. 569/u);
    assert.equal(createHash("sha256").update(await readFile(policy)).digest("hex"), createHash("sha256").update(policyText).digest("hex"), "the document file is unchanged");

    assert.equal((await run("matter", "delete", "Other matter")).code, 3);
    assert.equal((await run("matter", "delete", "Other matter", "--yes")).code, 0);
    assert.equal((await run("matter", "list", "--json")).json().length, 1);
  } finally {
    await model.close();
    await home.cleanup();
  }
});
