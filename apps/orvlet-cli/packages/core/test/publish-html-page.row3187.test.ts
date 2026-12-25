import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { embedLocalImages, publishHtmlPageToolEntry } from "../src/tool/handlers/publish-html-page.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

test("local images inside the project are embedded; outside, network, missing and wrong types are not", () => {
  const base = mkdtempSync(join(tmpdir(), "orvlet-row3187-"));
  const root = join(base, "project");
  mkdirSync(join(root, "img"), { recursive: true });
  writeFileSync(join(root, "img", "a.png"), PNG);
  writeFileSync(join(base, "secret.png"), PNG);
  symlinkSync(join(base, "secret.png"), join(root, "link.png"));
  writeFileSync(join(root, "notes.txt"), "x");
  const html = [
    '<img src="img/a.png">', '<img src="img/a.png" alt="again">', "<img src='../secret.png'>", '<img src="link.png">',
    '<img src="https://example.com/x.png">', '<img src="missing.png">', '<img src="notes.txt">', '<img src="data:image/png;base64,AAAA">',
  ].join("\n");
  return embedLocalImages(html, root).then(({ html: out, embedded, skipped }) => {
    try {
      assert.equal(embedded, 2);
      assert.ok(out.includes("data:image/png;base64,iVBOR"));
      assert.deepEqual(skipped.map((s) => s.reason).sort(), ["network images are not available to a page", "not a supported image type", "not found", "outside the project", "outside the project"].sort());
      assert.ok(!out.includes("secret.png") && !out.includes("example.com"));
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});

test("the tool returns the stored page and reports what it embedded", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-row3187-tool-"));
  try {
    writeFileSync(join(root, "c.png"), PNG);
    const result = (await publishHtmlPageToolEntry.handler(
      { title: "Chart", html: '<html><body><img src="c.png"><script>1</script></body></html>' },
      { workspaceRoot: root, workingDirectory: root } as never,
    )) as { status: string; embeddedImages: number; html: string; bytes: number };
    assert.equal(result.status, "published");
    assert.equal(result.embeddedImages, 1);
    assert.ok(result.bytes === Buffer.byteLength(result.html));
    assert.equal(publishHtmlPageToolEntry.metadata.name, "publish_html_page");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
