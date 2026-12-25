// Real-model acceptance for the re-scoped domain workspaces (rows 1484, 1486, 1487, 1482;
// specs/health-record-timeline.md, specs/filing-cited-research.md, specs/legal-matter-research.md,
// specs/local-semantic-analytics.md): the built `orvlet` CLI against a real local GGUF served by
// llama-server on 127.0.0.1 behind a counting proxy, in a disposable HOME, over the committed
// fixtures in tests/fixtures/rescope. Every claim the CLI keeps is re-verified here from the store.
//   node scripts/verify-rescope-domain-real-model.mjs --model <GGUF> --receipt <dir> [--row 1484,1486,1487,1482]
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { MODEL_ID, cli, isolatedEnv, startCountingProxy, startLlama, stopAll, writeProvider } from "./rescope-real-model-harness.mjs";

const { values } = parseArgs({ options: { model: { type: "string" }, receipt: { type: "string" }, row: { type: "string", default: "1484,1486,1487,1482" }, server: { type: "string", default: "llama-server" }, "context-window": { type: "string", default: "16384" } } });
if (!values.model || !values.receipt) throw new Error("--model <GGUF> and --receipt <dir> are required");
const FX = resolve(import.meta.dirname, "../tests/fixtures/rescope");
const rows = values.row.split(",").map((r) => r.trim());
const work = await mkdtemp(join(tmpdir(), "orvlet-rescope-real-"));
const fold = (s) => s.normalize("NFKC").toLowerCase().replace(/[‘’]/gu, "'").replace(/[“”]/gu, '"').replace(/[‐-―]/gu, "-").replace(/\s+/gu, " ").trim();

const llama = await startLlama({ server: values.server, model: values.model, contextWindow: Number(values["context-window"]) });
const proxy = await startCountingProxy(llama.port);
const results = {};

async function scenario(row, body) {
  const home = join(work, `home-${row}`);
  const lab = join(home, "lab");
  await mkdir(lab, { recursive: true });
  await writeProvider(home, proxy.port, Number(values["context-window"]));
  const env = isolatedEnv(home);
  const checks = [];
  const log = [];
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) });
  const run = async (...args) => {
    const r = await cli(env, lab, args);
    log.push({ args: r.args, code: r.code, wallMs: r.wallMs, stdout: r.stdout.slice(0, 4000), stderr: r.stderr.slice(0, 2000) });
    return r;
  };
  try {
    await body({ run, check, lab, proxy });
  } catch (error) {
    check("scenario completed without an exception", false, String(error?.stack ?? error));
  }
  results[row] = { pass: checks.every((c) => c.ok), checks, log };
}

if (rows.includes("1484")) await scenario("1484", async ({ run, check }) => {
  for (const f of ["export.xml", "observation-example-heart-rate.json", "observation-example-bloodpressure.json", "condition-example.json", "ccd2.xml"]) {
    check(`import ${f}`, (await run("health", "import", join(FX, "health", f))).code === 0);
  }
  const before = proxy.counter.chat;
  const refused = await run("health", "ask", "--task", "chat-real", "--model", MODEL_ID, "What were my blood pressure readings?");
  check("ask without a grant exits 3 and sends no model request", refused.code === 3 && proxy.counter.chat === before, { code: refused.code, sent: proxy.counter.chat - before });
  check("grant vital", (await run("health", "grant", "chat-real", "--category", "vital")).code === 0);
  const context = (await run("health", "context", "--task", "chat-real", "--json")).json ?? [];
  const granted = new Set(context.map((i) => i.id));
  const ask = await run("health", "ask", "--task", "chat-real", "--model", MODEL_ID, "--json", "What were my systolic blood pressure readings, and when?");
  const a = ask.json;
  check("granted ask answers through the real model in one request", ask.code === 0 && proxy.counter.chat - before === 1 && typeof a?.answer === "string" && a.answer.length > 0, { code: ask.code, stderr: ask.stderr.slice(0, 400) });
  check("at least one citation resolves to a granted record", (a?.cited ?? []).length >= 1, { cited: a?.cited, unresolved: a?.unresolved });
  check("every resolved citation is inside the grant", (a?.cited ?? []).every((c) => granted.has(c.id)));
  const sent = proxy.counter.bodies.at(-1) ?? "";
  check("records outside the granted category were not sent", !sent.includes("Burnt Ear") && !sent.includes("Number of steps"));
  results.answer1484 = a?.answer ?? null;
});

if (rows.includes("1486")) await scenario("1486", async ({ run, check, lab }) => {
  const doc = join(lab, "aapl-20240928.htm");
  await writeFile(doc, gunzipSync(await readFile(join(FX, "filings", "aapl-20240928.htm.gz"))));
  await writeFile(join(lab, "facts.json"), gunzipSync(await readFile(join(FX, "filings", "CIK0000320193-companyfacts.json.gz"))));
  check("import the user-supplied 10-K", (await run("filings", "import", doc, "--cik", "320193", "--accession", "0000320193-24-000123", "--form", "10-K", "--filed", "2024-11-01", "--company", "Apple Inc.")).code === 0);
  check("import company facts", (await run("filings", "import-facts", join(lab, "facts.json"))).code === 0);
  await writeFile(join(lab, "model.json"), JSON.stringify({ name: "core", metrics: [
    { id: "revenue", concepts: ["us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax", "us-gaap:Revenues"] }, { id: "grossProfit", concepts: ["GrossProfit"] },
    { id: "netIncome", concepts: ["NetIncomeLoss"] }, { id: "grossMargin", formula: "grossProfit / revenue" },
  ] }));
  check("save the model", (await run("filings", "model", "save", "core", join(lab, "model.json"))).code === 0);
  const before = proxy.counter.chat;
  const r = await run("filings", "research", "320193", "--question", "How did Mac, iPad and Services net sales and the gross margin develop in fiscal 2024?", "--model", MODEL_ID, "--financial-model", "core", "--json");
  const d = r.json;
  check("research runs through the real model in one request", r.code === 0 && proxy.counter.chat - before === 1, { code: r.code, stderr: r.stderr.slice(0, 400) });
  const kept = (d?.claims ?? []).filter((c) => c.status === "proposed");
  check("at least one claim is kept with resolved citations", kept.length >= 1, { claims: d?.claims?.map((c) => ({ id: c.id, status: c.status, reasons: c.reasons, text: c.text })) });
  let independent = true;
  for (const c of kept) for (const cit of c.citations.filter((x) => x.kind === "section")) {
    const section = await run("filings", "section", cit.accession, cit.item);
    if (section.code !== 0 || !fold(section.stdout).includes(fold(cit.quote))) independent = false;
  }
  check("every kept section quote occurs verbatim in the stored Item (re-checked here)", independent);
  if (d?.id && kept.length) {
    check("review accepts the kept claims", (await run("filings", "review", d.id, "--accept", kept.map((c) => c.id).join(","))).code === 0);
    const out = join(lab, "report.md");
    check("report written", (await run("filings", "report", d.id, "--out", out)).code === 0);
    const report = await readFile(out, "utf8");
    check("report has only accepted claims and the advice statement", report.includes("not investment advice") && kept.every((c) => report.includes(c.text)) && (d.claims.filter((c) => c.status === "withheld").every((c) => !report.includes(`- ${c.text}\n`))));
    results.report1486 = report;
  }
});

if (rows.includes("1487")) await scenario("1487", async ({ run, check, lab }) => {
  await writeFile(join(lab, "usc17.xml"), gunzipSync(await readFile(join(FX, "legal", "usc17.xml.gz"))));
  await copyFile(join(FX, "legal", "blog-policy.md"), join(lab, "blog-policy.md"));
  const policyHash = createHash("sha256").update(await readFile(join(lab, "blog-policy.md"))).digest("hex");
  check("create matter", (await run("legal", "matter", "create", "Parody blog")).code === 0);
  for (const f of [join(lab, "usc17.xml"), join(FX, "legal", "campbell.json"), join(FX, "legal", "sony.json"), join(FX, "legal", "kelly.json")]) check(`import ${f.split("/").pop()}`, (await run("legal", "import", "Parody blog", f)).code === 0);
  const doc = (await run("legal", "import", "Parody blog", join(lab, "blog-policy.md"), "--json")).json;
  check("set playbook", (await run("legal", "playbook", "set", "Parody blog", join(FX, "legal", "playbook.json"))).code === 0);
  const before = proxy.counter.chat;
  const r = await run("legal", "draft", "Parody blog", "--question", "Is a commercial parody of a song a fair use, and what should the blog's reuse policy say?", "--model", MODEL_ID, "--document", doc?.id ?? "", "--court", "Supreme Court", "--json");
  const d = r.json;
  check("draft runs through the real model in one request", r.code === 0 && proxy.counter.chat - before === 1, { code: r.code, stderr: r.stderr.slice(0, 400) });
  const kept = (d?.sections ?? []).flatMap((s) => s.paragraphs.filter((p) => p.kept));
  check("at least one paragraph is kept with verified citations", kept.length >= 1, { sections: d?.sections, edits: d?.edits });
  let independent = true;
  for (const p of kept) for (const c of p.citations) {
    const passage = await run("legal", "passage", "Parody blog", c.passage);
    if (passage.code !== 0 || !fold(passage.stdout).includes(fold(c.quote))) independent = false;
  }
  check("every kept quote occurs verbatim in its stored passage (re-checked here)", independent);
  if (d?.id) {
    const early = await run("legal", "export", "Parody blog", d.id, "--out", join(lab, "memo.md"));
    check("export is refused while sections are unreviewed", early.code === 3 || kept.length === 0);
    for (let i = 1; i <= d.sections.length; i += 1) await run("legal", "review", "Parody blog", d.id, "--section", String(i), "--approve");
    for (const e of d.edits.filter((x) => x.status === "proposed")) await run("legal", "review", "Parody blog", d.id, "--edit", e.id, "--approve");
    check("export after review", (await run("legal", "export", "Parody blog", d.id, "--out", join(lab, "memo.md"))).code === 0);
    check("redline written", (await run("legal", "redline", "Parody blog", d.id, "--out", join(lab, "redline.md"))).code === 0);
    const memo = await readFile(join(lab, "memo.md"), "utf8").catch(() => "");
    const red = await readFile(join(lab, "redline.md"), "utf8").catch(() => "");
    check("memo carries the review notice and citations", memo.includes("Nothing was filed or sent") && memo.includes("## Citations"));
    check("redline applies the deterministic playbook rule", red.includes("~~in full~~ **only to the extent the parody needs**"));
    check("the user's document file is unchanged", createHash("sha256").update(await readFile(join(lab, "blog-policy.md"))).digest("hex") === policyHash);
    results.memo1487 = memo;
    results.redline1487 = red;
  }
});

if (rows.includes("1482")) await scenario("1482", async ({ run, check, lab }) => {
  for (const f of ["orders.csv", "crm.sqlite", "products.parquet", "model.json"]) await copyFile(join(FX, "analytics", f), join(lab, f));
  check("sources", (await run("analytics", "source", "add", "orders", "orders.csv")).code === 0 && (await run("analytics", "source", "add", "crm", "crm.sqlite")).code === 0 && (await run("analytics", "source", "add", "products", "products.parquet")).code === 0);
  check("model", (await run("analytics", "model", "set", "model.json")).code === 0);
  const before = proxy.counter.chat;
  const q1 = await run("analytics", "ask", "What was total revenue by sales region?", "--model", MODEL_ID, "--json");
  const r1 = q1.json;
  check("the real model's proposal validates and runs", q1.code === 0 && proxy.counter.chat - before === 1, { code: q1.code, stdout: q1.stdout.slice(0, 600) });
  const byRegion = Object.fromEntries((r1?.result?.rows ?? []).map((r) => [r.region ?? "(none)", r.revenue]));
  check("revenue by region equals the hand-computed totals", byRegion.North === 545 && byRegion.South === 314 && byRegion.West === 75, { proposal: r1?.proposal, rows: r1?.result?.rows });
  const q2 = await run("analytics", "ask", "Revenue by product category for orders in August 2026 only", "--model", MODEL_ID, "--json");
  const r2 = q2.json;
  const byCat = Object.fromEntries((r2?.result?.rows ?? []).map((r) => [r.category, r.revenue]));
  check("a filtered question validates and returns the August totals, or is refused with errors and not run", (q2.code === 0 && byCat.Hardware === 184 && byCat.Software === 75) || (q2.code === 3 && (r2?.errors ?? []).length > 0 && !r2?.result), { code: q2.code, proposal: r2?.proposal, errors: r2?.errors, rows: r2?.result?.rows });
  const sent = proxy.counter.bodies.slice(-2).join("");
  check("no data rows were sent to the model", !sent.includes("Ada Supply") && !sent.includes("Birch"));
});

proxy.close();
llama.stop();
stopAll();
const result = { scope: "Real local GGUF via llama-server on 127.0.0.1 behind a counting proxy; built orvlet CLI; disposable HOME.", model: values.model, server: llama.version, contextWindow: llama.props?.default_generation_settings?.n_ctx ?? null, proxyRequests: { chat: proxy.counter.chat, other: proxy.counter.other }, rows: results };
await mkdir(resolve(values.receipt), { recursive: true });
await writeFile(join(resolve(values.receipt), "real-model-run.json"), `${JSON.stringify(result, null, 2)}\n`);
await rm(work, { recursive: true, force: true });
const summary = rows.map((r) => `${r}: ${results[r]?.pass ? "PASS" : "FAIL"} (${(results[r]?.checks ?? []).filter((c) => c.ok).length}/${(results[r]?.checks ?? []).length})`).join("\n");
console.log(summary);
process.exit(rows.every((r) => results[r]?.pass) ? 0 : 1);
