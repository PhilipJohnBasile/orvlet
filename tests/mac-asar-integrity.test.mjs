import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { asarHeaderHash, refreshMacAsarIntegrity, verifyMacAsarIntegrity } from "../packages/desktop/scripts/mac-asar-integrity.mjs";

const run = promisify(execFile);
const require = createRequire(new URL("../packages/desktop/package.json", import.meta.url));
const { createPackage, getRawHeader } = require("@electron/asar");

async function archiveFixture(t) {
  const path = await mkdtemp(join(tmpdir(), "orvlet-asar-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  const resources = join(path, "Resources");
  const archive = join(resources, "app.asar");
  const src = join(path, "src");
  await mkdir(resources);
  await mkdir(src);
  await writeFile(join(src, "example-π.js"), "export default 42;");
  await createPackage(src, archive);
  return { archive, resources, plist: join(path, "Info.plist") };
}

test("header digest matches the Electron ASAR reader and rejects malformed archives", async (t) => {
  const { archive } = await archiveFixture(t);
  const expected = createHash("sha256").update(getRawHeader(archive).headerString).digest("hex");
  assert.equal(await asarHeaderHash(archive), expected);
  const packed = await readFile(archive);
  assert.notEqual(createHash("sha256").update(packed).digest("hex"), expected);
  const invalid = Buffer.from(packed);
  invalid.writeUInt32LE(0xffffffff, 12);
  for (const bytes of [Buffer.alloc(0), packed.subarray(0, 17), invalid]) {
    await writeFile(archive, bytes);
    await assert.rejects(asarHeaderHash(archive), /Invalid packaged ASAR header/u);
  }
});

test("Mac repack refreshes the app digest before signing and preserves other plist values",
  { skip: process.platform !== "darwin" }, async (t) => {
    const { resources, archive, plist } = await archiveFixture(t);
    const other = { algorithm: "SHA256", hash: "a".repeat(64) };
    const info = { CFBundleName: "Orvlet", ElectronAsarIntegrity: { "Resources/default_app.asar": other } };
    const prepare = async () => {
      await writeFile(plist, JSON.stringify(info));
      await run("/usr/bin/plutil", ["-convert", "binary1", plist]);
    };
    await prepare();
    await assert.rejects(refreshMacAsarIntegrity(resources), /Expected builder SHA256/u);
    info.ElectronAsarIntegrity["Resources/app.asar"] = { ...other };
    await prepare();
    const expected = createHash("sha256").update(getRawHeader(archive).headerString).digest("hex");
    const stale = await readFile(plist);
    await assert.rejects(verifyMacAsarIntegrity(resources), /does not match/u);
    assert.deepEqual(await readFile(plist), stale);
    assert.equal(await refreshMacAsarIntegrity(resources), expected);
    assert.equal(await verifyMacAsarIntegrity(resources), expected);
    const observe = await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist]);
    info.ElectronAsarIntegrity["Resources/app.asar"].hash = expected;
    assert.deepEqual(JSON.parse(observe.stdout), info);
    const once = await readFile(plist);
    await refreshMacAsarIntegrity(resources);
    assert.deepEqual(await readFile(plist), once);
  });

test("the packager refreshes the Mac integrity metadata after the final repack", async () => {
  const config = await readFile(new URL("../packages/desktop/electron-builder.config.js", import.meta.url), "utf8");
  const finalPack = config.indexOf("afterPack:stripPackagedSourcemapReferences");
  const docTypes = config.indexOf("afterPack:addOpenAnyFileDocumentType");
  const update = config.indexOf("refreshMacAsarIntegrity(resolvePackagedResourcesDir(context))");
  const sign = config.indexOf("afterSign: async");
  const widget = config.indexOf("afterSign:embedWidgetExtension");
  const verify = config.indexOf("verifyMacAsarIntegrity(resolvePackagedResourcesDir(context))");
  assert.ok(finalPack > 0 && docTypes > finalPack && update > docTypes && update < sign);
  assert.ok(widget > sign && verify > widget);
});
