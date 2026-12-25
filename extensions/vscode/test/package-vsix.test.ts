// Run with: pnpm exec tsx --test extensions/vscode/test/package-vsix.test.ts
// specs/ide-companion.md: the .vsix is a valid archive with the manifest VS Code reads, a CommonJS
// bundle that only requires `vscode` and Node built-ins, the license and the bundled packages'
// license texts. Nothing is installed.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { inflateRawSync } from "node:zlib";
// @ts-expect-error -- a plain ES module script without type declarations.
import { packageVsix } from "../scripts/package-vsix.mjs";

function readZip(buffer: Buffer): Map<string, Buffer> {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, "end of central directory");
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const files = new Map<string, Buffer>();
  for (let index = 0; index < count; index += 1) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    files.set(name, inflateRawSync(buffer.subarray(start, start + compressedSize)));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

test("the .vsix contains the manifest, the CommonJS bundle, the license and the notices", async () => {
  const { outFile } = (await packageVsix()) as { outFile: string };
  const files = readZip(await readFile(outFile));
  assert.deepEqual([...files.keys()].sort(), [
    "[Content_Types].xml",
    "extension.vsixmanifest",
    "extension/LICENSE.txt",
    "extension/THIRD-PARTY-NOTICES.txt",
    "extension/dist/extension.js",
    "extension/package.json",
  ]);
  const manifest = JSON.parse(files.get("extension/package.json")!.toString("utf8"));
  assert.equal(manifest.main, "./dist/extension.js");
  assert.equal(manifest.license, "Apache-2.0");
  assert.equal(manifest.type, undefined, "the bundle is CommonJS");
  assert.equal(manifest.devDependencies, undefined);
  assert.equal(manifest.scripts, undefined);
  assert.equal(manifest.capabilities.untrustedWorkspaces.supported, false);
  assert.equal(manifest.contributes.configuration.properties["orvlet.bridgeFile"].scope, "machine");

  const bundle = files.get("extension/dist/extension.js")!.toString("utf8");
  const required = new Set([...bundle.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]));
  for (const name of required) assert.ok(name === "vscode" || name?.startsWith("node:"), `unexpected require ${name}`);
  assert.ok(required.has("vscode"));
  assert.doesNotMatch(bundle, /https?:\/\/(?!schemas\.|www\.w3\.org|github\.com)[a-z0-9.-]+\.[a-z]{2,}\/[^"\s]*(telemetry|analytics)/i);

  assert.match(files.get("extension/LICENSE.txt")!.toString("utf8"), /Apache License/);
  assert.match(files.get("extension/THIRD-PARTY-NOTICES.txt")!.toString("utf8"), /zod@\S+ \(MIT\)/);
  assert.match(files.get("extension.vsixmanifest")!.toString("utf8"), /Id="orvlet-vscode" Version="0\.1\.0" Publisher="orvlet"/);
});
