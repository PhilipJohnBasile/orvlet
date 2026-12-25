// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/masked-credential-files-row1809.test.ts
// Row 1809 (specs/command-sandbox.md, "Credential masking"): file tools never read a masked
// credential file; a Read gets the masked copy and a folder search leaves the file out.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { executor, errorText, withLayout } from "./support-perms2-harness.ts";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.c2lnbmF0dXJlLXZhbHVlLTEyMw";

test("a masked credential file is read as its masked copy; the real secret never reaches the model", async () => {
  await withLayout(async (layout) => {
    const file = join(layout.project, "config", "creds.ini");
    await writeFile(file, `key = AKIAIOSFODNN7EXAMPLE\ntoken = ${JWT}\nregion = us-east-1\n`);
    const run = executor(layout, {
      mode: "yolo",
      policy: { maskedFiles: [{ path: file, spans: ["AKIA[0-9A-Z]{16}"] }] },
    });
    const read = await run.run("Read", { file_path: "config/creds.ini" });
    const text = errorText(read);
    assert.match(text, /credential file/u);
    assert.match(text, /region = us-east-1/u);
    assert.match(text, /orvlet-masked-credential/u);
    assert.doesNotMatch(text, /AKIAIOSFODNN7EXAMPLE|user-123|c2lnbmF0dXJl/u);
    assert.match(text, /eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0\./u, "a JWT is replaced by a token of the same shape");
    // The whole-file form gives only the sentinel.
    const whole = executor(layout, { mode: "yolo", policy: { maskedFiles: [{ path: file }] } });
    const wholeText = errorText(await whole.run("Read", { file_path: file }));
    assert.doesNotMatch(wholeText, /region = us-east-1/u);
    assert.match(wholeText, /orvlet-masked-credential/u);
    // A folder search leaves the file out.
    const grep = await run.run("Grep", { pattern: "region", path: "config", output_mode: "files_with_matches" });
    assert.doesNotMatch(errorText(grep), /creds\.ini/u);
    // Other files read normally.
    assert.equal((await run.run("Read", { file_path: "notes.txt" })).success, true);
  });
});
