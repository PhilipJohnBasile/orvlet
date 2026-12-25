// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/filings-command.row1486.test.ts
// `orvlet filings` (specs/filing-cited-research.md): the BUILT CLI in an isolated HOME against a
// loopback EDGAR mirror. The mirror serves the real Apple submissions and company facts JSON
// (fetched from data.sec.gov for this test) and the real Apple FY2024 10-K document; only the
// ticker map is a one-entry stand-in. A scripted loopback model proposes claims.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { CLI_BUNDLE, REPO_ROOT, createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

const FX = join(REPO_ROOT, "tests/fixtures/rescope/filings");
const ACCESSION = "0000320193-24-000123";
const QUOTE = "Mac net sales increased during 2024 compared to 2023 due primarily to higher net sales of laptops.";

async function startMirror() {
  const files: Record<string, Buffer> = {
    "/files/company_tickers.json": Buffer.from(JSON.stringify({ 0: { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." } })),
    "/submissions/CIK0000320193.json": gunzipSync(await readFile(join(FX, "CIK0000320193-submissions.json.gz"))),
    "/api/xbrl/companyfacts/CIK0000320193.json": gunzipSync(await readFile(join(FX, "CIK0000320193-companyfacts.json.gz"))),
    "/Archives/edgar/data/320193/000032019324000123/aapl-20240928.htm": gunzipSync(await readFile(join(FX, "aapl-20240928.htm.gz"))),
  };
  const seen: { url: string; ua: string; at: number }[] = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url ?? "", ua: String(req.headers["user-agent"] ?? ""), at: Date.now() });
    const body = files[req.url ?? ""];
    res.writeHead(body ? 200 : 404, { "content-type": "application/octet-stream" });
    res.end(body ?? "not found");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  return { base: `http://127.0.0.1:${port}`, seen, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

test("filings: attributable fetch, cited model, verified claims, review and report", { skip: !existsSync(CLI_BUNDLE) }, async () => {
  const mirror = await startMirror();
  const model = await startFakeModel(() => ({
    text: JSON.stringify({
      claims: [
        { text: "Mac net sales grew in fiscal 2024 on higher laptop sales.", citations: [{ kind: "section", accession: ACCESSION, item: "Item 7", quote: QUOTE }] },
        { text: "Apple says iPhone sales tripled.", citations: [{ kind: "section", accession: ACCESSION, item: "Item 7", quote: "iPhone net sales tripled during 2024 because of new models." }] },
        { text: "Gross margin was 46.2% in fiscal 2024.", citations: [{ kind: "metric", metric: "grossMargin", end: "2024-09-28" }] },
        { text: "Revenue was $500 billion in fiscal 2024.", citations: [{ kind: "metric", metric: "revenue", end: "2024-09-28" }] },
        { text: "Net income was $93.7 billion.", citations: [{ kind: "fact", factId: "us-gaap:NetIncomeLoss[USD]@0000320193-24-000123:2023-10-01..2024-09-28" }] },
        { text: "Something without evidence.", citations: [] },
      ],
    }),
  }), { respondToAll: true });
  const home = await createIsolatedHome(model.port, { supportsJsonSchemaOutput: true });
  const env = { ...home.env, ORVLET_SEC_DATA_BASE_URL: mirror.base, ORVLET_SEC_WWW_BASE_URL: mirror.base };
  const run = async (...args: string[]) => {
    const r = await runCli(["filings", ...args], { env, cwd: home.workspace, timeoutMs: 120_000 });
    return { ...r, json: () => JSON.parse(r.stdout) };
  };
  try {
    const refused = await run("fetch", "AAPL");
    assert.equal(refused.code, 3);
    assert.match(refused.stderr, /contact e-mail/u);
    assert.equal((await run("fetch", "AAPL", "--user-agent", "Just a name")).code, 3);
    assert.equal(mirror.seen.length, 0, "nothing is requested without a declared User-Agent");

    const ua = "Test Researcher researcher@example.org";
    const fetched = await run("fetch", "AAPL", "--user-agent", ua, "--accession", ACCESSION);
    assert.equal(fetched.code, 0, fetched.stderr);
    assert.deepEqual(mirror.seen.map((s) => s.url), [
      "/files/company_tickers.json", "/submissions/CIK0000320193.json", "/api/xbrl/companyfacts/CIK0000320193.json",
      "/Archives/edgar/data/320193/000032019324000123/aapl-20240928.htm",
    ]);
    assert.ok(mirror.seen.every((s) => s.ua === ua));
    for (let i = 1; i < mirror.seen.length; i += 1) assert.ok(mirror.seen[i]!.at - mirror.seen[i - 1]!.at >= 110, "requests are spaced");
    assert.equal((fetched.stderr.match(/^GET /gmu) ?? []).length, 4, "every URL is printed");

    const list = (await run("list", "--json")).json();
    const filing = list.filings.find((f: { accession: string }) => f.accession === ACCESSION);
    assert.equal(filing.origin, "edgar");
    assert.equal(filing.sha256, "ba4222c4fbd8ddfbd63982bcef63ffefba232bf079a89d628418be5f10935af0");
    const sections = (await run("sections", ACCESSION, "--json")).json() as { id: string }[];
    for (const id of ["Item 1", "Item 1A", "Item 7", "Item 7A", "Item 8"]) assert.ok(sections.some((s) => s.id === id), id);

    const definition = join(home.workspace, "model.json");
    await writeFile(definition, JSON.stringify({ name: "core", metrics: [
      { id: "revenue", concepts: ["us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax", "us-gaap:Revenues", "us-gaap:SalesRevenueNet"] },
      { id: "grossProfit", concepts: ["GrossProfit"] },
      { id: "netIncome", concepts: ["NetIncomeLoss"] },
      { id: "grossMargin", formula: "grossProfit / revenue" },
      { id: "missing", concepts: ["NoSuchConcept"] },
      { id: "broken", formula: "missing / revenue" },
    ] }));
    assert.equal((await run("model", "save", "core", definition)).code, 0);
    const rows = (await run("model", "run", "core", "AAPL", "--json")).json().rows as { end: string; values: Record<string, { value: number | null; factIds: string[]; missing: string[] }> }[];
    const fy24 = rows.find((r) => r.end === "2024-09-28")!;
    assert.equal(fy24.values.revenue!.value, 391035000000);
    assert.equal(fy24.values.netIncome!.value, 93736000000);
    assert.ok(Math.abs(fy24.values.grossMargin!.value! - 180683 / 391035) < 1e-9);
    assert.equal(fy24.values.grossMargin!.factIds.length, 2);
    assert.ok(fy24.values.revenue!.factIds[0]!.includes("@0000320193-24-000123:2023-10-01..2024-09-28"));
    assert.equal(fy24.values.broken!.value, null);
    assert.deepEqual(fy24.values.broken!.missing, ["missing"]);

    const draft = (await run("research", "AAPL", "--question", "How did Mac and margin develop in fiscal 2024?", "--model", "fixture/fixture-model", "--financial-model", "core", "--json")).json();
    assert.equal(draft.requestsSent, 1);
    const status = Object.fromEntries(draft.claims.map((c: { id: string; status: string }) => [c.id, c.status]));
    assert.deepEqual(status, { c1: "proposed", c2: "withheld", c3: "proposed", c4: "withheld", c5: "proposed", c6: "withheld" });
    assert.match(draft.claims[1].reasons.join(), /quote is not in/u);
    assert.match(draft.claims[3].reasons.join(), /matches no cited/u);
    const sent = JSON.stringify(model.requests.at(-1));
    assert.ok(sent.includes(ACCESSION) && sent.includes("grossMargin="), "passages and model values are sent");

    assert.equal((await run("review", draft.id, "--accept", "c2")).code, 3, "a withheld claim cannot be accepted");
    assert.equal((await run("review", draft.id, "--accept", "c1,c3", "--reject", "c5")).code, 0);
    const out = join(home.workspace, "report.md");
    assert.equal((await run("report", draft.id, "--out", out)).code, 0);
    const report = await readFile(out, "utf8");
    assert.match(report, /not investment advice/u);
    assert.ok(report.includes(QUOTE) && report.includes(`${ACCESSION} (10-K, filed 2024-11-01), Item 7`));
    assert.ok(report.includes("grossMargin = 0.46206"));
    assert.ok(!report.includes("tripled") && !report.includes("$500 billion") && !report.includes("93.7"), "only accepted claims are reported");
    assert.match(report, /Accepted 2; pending review 0; rejected 1; withheld \(citation did not resolve\) 3/u);

    // A stored copy that changed can no longer back a citation.
    const stored = join(home.home, ".orvlet", "cli", "filings", "documents", `${ACCESSION}.htm`);
    await writeFile(stored, "tampered");
    const tampered = await run("section", ACCESSION, "7");
    assert.equal(tampered.code, 1);
    assert.match(tampered.stderr, /changed since it was stored/u);
  } finally {
    await model.close();
    await mirror.close();
    await home.cleanup();
  }
});
