// Run with: pnpm exec tsx --test tests/knowledge-link-import.row2380.test.ts
// Real HTTP server on loopback; the product guard is exercised with and without the private-host opt-in.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { htmlToMarkdown, importKnowledgeLinks, isPrivateAddress } from "../packages/services/src/knowledge/knowledgeLinkImport.ts";

const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
const server = createServer((req, res) => {
  const path = req.url ?? "";
  if (path === "/page") res.writeHead(200, { "content-type": "text/html" }).end("<html><head><title>Hello</title><script>x()</script></head><body><h2>Part</h2><p>One &amp; two</p></body></html>");
  else if (path === "/doc.pdf") res.writeHead(200, { "content-type": "application/pdf" }).end(PDF);
  else if (path === "/fake.pdf") res.writeHead(200, { "content-type": "application/pdf" }).end("not a pdf");
  else if (path === "/data.csv") res.writeHead(200, { "content-type": "text/csv" }).end("a,b\n1,2\n");
  else if (path === "/bin") res.writeHead(200, { "content-type": "application/zip" }).end("PK");
  else if (path === "/redir") res.writeHead(302, { location: "/page" }).end();
  else if (path === "/loop") res.writeHead(302, { location: "/loop" }).end();
  else if (path === "/big") res.writeHead(200, { "content-type": "text/plain" }).end(Buffer.alloc(2048));
  else res.writeHead(404).end();
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => server.close());

test("HTML, PDF and file links each become a document with a per-link result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p8-links-"));
  const results = await importKnowledgeLinks({
    urls: [`${base}/page`, `${base}/doc.pdf`, `${base}/data.csv`, `${base}/fake.pdf`, `${base}/bin`, `${base}/missing`, `${base}/redir`, "not a link", `${base}/page`],
    destinationDir: dir,
    allowPrivateHosts: true,
  });
  assert.equal(results.length, 8, "a repeated link is imported once");
  const by = (suffix: string) => results.find((entry) => entry.url.endsWith(suffix))!;
  assert.deepEqual([by("/page").status, (by("/page") as { kind: string }).kind], ["saved", "html"]);
  assert.equal((by("/doc.pdf") as { kind: string }).kind, "pdf");
  assert.equal((by("/data.csv") as { kind: string }).kind, "file");
  assert.match((by("/fake.pdf") as { reason: string }).reason, /not/u);
  assert.match((by("/bin") as { reason: string }).reason, /application\/zip/u);
  assert.match((by("/missing") as { reason: string }).reason, /404/u);
  assert.equal(by("/redir").status, "saved");
  assert.equal(by("not a link").status, "failed");
  const saved = readdirSync(dir);
  assert.ok(saved.some((name) => name.endsWith(".pdf")) && saved.some((name) => name.endsWith(".md")) && saved.some((name) => name.endsWith(".csv")));
  const md = readFileSync(join(dir, saved.find((name) => name.endsWith(".md"))!), "utf8");
  assert.match(md, /^# Hello/u);
  assert.match(md, /## Part/u);
  assert.match(md, /One & two/u);
  assert.doesNotMatch(md, /x\(\)/u);
  assert.equal(readFileSync(join(dir, saved.find((name) => name.endsWith(".pdf"))!)).subarray(0, 5).toString(), "%PDF-");
});

test("loopback and private addresses are refused by default, size and redirect caps hold", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p8-links-"));
  const [local] = await importKnowledgeLinks({ urls: [`${base}/page`], destinationDir: dir });
  assert.equal(local!.status, "failed");
  assert.match((local as { reason: string }).reason, /Local network/u);
  const viaDns = await importKnowledgeLinks({ urls: ["http://internal.example/x"], destinationDir: dir, resolveHost: async () => ["10.0.0.5"] });
  assert.equal(viaDns[0]!.status, "failed");
  const big = await importKnowledgeLinks({ urls: [`${base}/big`], destinationDir: dir, allowPrivateHosts: true, maxBytes: 1024 });
  assert.match((big[0] as { reason: string }).reason, /larger/u);
  const loop = await importKnowledgeLinks({ urls: [`${base}/loop`], destinationDir: dir, allowPrivateHosts: true });
  assert.match((loop[0] as { reason: string }).reason, /redirects/u);
  const creds = await importKnowledgeLinks({ urls: ["https://user:pw@example.com/x"], destinationDir: dir, resolveHost: async () => ["93.184.216.34"] });
  assert.match((creds[0] as { reason: string }).reason, /credentials/u);
  const scheme = await importKnowledgeLinks({ urls: ["file:///etc/passwd", "ftp://example.com/x"], destinationDir: dir });
  assert.ok(scheme.every((entry) => entry.status === "failed"));
});

test("address classification", () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.1.1", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) assert.equal(isPrivateAddress(address), true, address);
  for (const address of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700::1111"]) assert.equal(isPrivateAddress(address), false, address);
  assert.match(htmlToMarkdown("<p>a</p><p>b</p>"), /a\nb/u);
});
