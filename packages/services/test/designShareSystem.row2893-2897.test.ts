// Row 2893 (default, remix, SCSS/components/design sources) and row 2897 (folder bundle and the LAN
// link with per-person identities). Run with:
// pnpm exec tsx --test packages/services/test/designShareSystem.row2893-2897.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { crc32, deflateSync } from "node:zlib";
import { join } from "node:path";
import test from "node:test";
import { extractDesignTokens } from "@orvlet/shared/design-system-extract";
import { createArtifactStore } from "../src/artifacts/artifactStore.js";
import { withDesignDocuments } from "../src/artifacts/designDocuments.js";
import { withDesignShare } from "../src/artifacts/designShareService.js";
import { withDesignSystems } from "../src/artifacts/designSystems.js";
import { acoColors, binarySourceFinding, pngColors } from "../src/artifacts/designSystemSourceFiles.js";

const DESIGN = `<!doctype html><html><head><title>Bakery</title></head><body><h1 id="hero">Sunrise Bakery</h1><p id="copy">Fresh bread daily.</p></body></html>`;

async function fixture(t: test.TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-design-rows-test-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "project");
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src/theme.scss"), "$brand: #3366ff;\n$paper: #ffffff;\n$ink: #111111;\n.button { background: $brand; color: $paper; padding: 6px 12px; }\n.nav { display: flex; gap: 8px; }\n");
  await mkdir(join(project, "assets"), { recursive: true });
  await writeFile(join(project, "assets/logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><path fill="#ff6600" d="M0 0h1v1z"/><circle stroke="#123456"/></svg>');
  await mkdir(join(project, "design"), { recursive: true });
  await writeFile(join(project, "design/prototype-1.html"), DESIGN);
  const isTaskWorkspace = async ({ taskId }: { taskId: string }) => taskId !== "stranger";
  const store = withDesignShare(
    withDesignSystems(
      withDesignDocuments(createArtifactStore({ rootDir: join(base, "artifacts") }), isTaskWorkspace, join(base, "data")),
      isTaskWorkspace,
      () => 1_760_000_000_000,
    ),
    isTaskWorkspace,
  );
  return { base, project, store, scope: { taskId: "task-1", workspacePath: project } };
}

test("SCSS, component rules and design sources reach the review and the published package", async (t) => {
  const { store, scope, project } = await fixture(t);
  const scan = await store.scanDesignSystemSources!(scope);
  assert.ok(scan.findings?.some((finding) => finding.path === "assets/logo.svg"), "the logo is a source");
  const extraction = extractDesignTokens(scan.files, scan.findings);
  assert.ok(extraction.tokens.some((token) => token.name === "color-accent" && token.value === "#3366ff"));
  assert.ok(extraction.tokens.some((token) => token.value === "#ff6600" && token.source.path === "assets/logo.svg"));
  const button = extraction.components.find((component) => component.name === "button");
  assert.ok(button, "the button rule is a component");
  assert.match(button!.css, /background: #3366ff;/u);
  assert.ok(extraction.components.some((component) => component.kind === "layout"));
  const published = await store.publishCodebaseDesignSystem!({
    ...scope,
    name: "Workspace system",
    tokens: extraction.tokens,
    components: extraction.components.map((component) => ({ name: component.name, css: component.css })),
    default: true,
  });
  assert.ok(published.record.files.some((file) => file.kind === "component" && /buttons?|button/u.test(file.path) || file.kind === "component"));
  const css = await readFile(join(project, "design/systems/workspace-system/versions/1.0.0/tokens.css"), "utf8");
  assert.match(css, /--ds-color-accent: #3366ff;/u);
  assert.deepEqual(await store.getDefaultDesignSystem!({ ...scope }), { systemId: "workspace-system", version: "1.0.0" });
  // The published default links the tokens into a prototype created afterwards, with no Apply press.
  const created = await store.createDesignDocument!({ taskId: "task-1", workspacePath: project, kind: "prototype" });
  const page = await readFile(created.path, "utf8");
  assert.match(page, /data-orvlet-design-system="workspace-system@1\.0\.0"/u);
  await assert.rejects(store.getDefaultDesignSystem!({ ...scope, taskId: "stranger" }), /does not belong/u);
});

test("Remix writes chat-proposed values as a new immutable version and keeps the old one", async (t) => {
  const { store, scope, project } = await fixture(t);
  await store.publishCodebaseDesignSystem!({ ...scope, name: "Brand", tokens: [{ name: "color-accent", value: "#3366ff" }, { name: "radius-button", value: "8px" }] });
  const remixed = await store.remixDesignSystemVersion!({ ...scope, systemId: "brand", changes: { "color-accent": "#ff6600", "radius-button": "2px" }, author: "Ann" });
  assert.equal(remixed.record.version, "1.1.0");
  assert.equal(remixed.record.tokens["color-accent"], "#ff6600");
  const old = await readFile(join(project, "design/systems/brand/versions/1.0.0/tokens.css"), "utf8");
  assert.match(old, /#3366ff/u, "the first version is immutable");
  const next = await readFile(join(project, "design/systems/brand/versions/1.1.0/tokens.css"), "utf8");
  assert.match(next, /#ff6600/u);
  assert.match(next, /2px/u);
  await assert.rejects(store.remixDesignSystemVersion!({ ...scope, systemId: "brand", changes: { "color-accent": "url(https://x.test/a)" } }), /cannot be used/u);
  await assert.rejects(store.remixDesignSystemVersion!({ ...scope, systemId: "brand", changes: {} }), /no token changes/u);
});

test("the folder bundle has four files and keeps revisions", async (t) => {
  const { store, scope, project } = await fixture(t);
  const bundle = await store.writeDesignShareBundle!({ ...scope, designPath: join(project, "design/prototype-1.html"), access: "comment", author: "Ann", people: [{ name: "Bo", access: "edit" }] });
  assert.match(bundle.folder, /design\/share\/prototype-1$/u);
  assert.deepEqual(bundle.files.sort(), ["README.txt", "index.html", "revisions.json", "share.json"]);
  const record = JSON.parse(await readFile(join(bundle.folder, "share.json"), "utf8"));
  assert.equal(record.access, "comment");
  assert.deepEqual(record.people, [{ name: "Bo", access: "edit" }]);
  await store.writeDesignShareBundle!({ ...scope, designPath: join(project, "design/prototype-1.html"), access: "view", author: "Bo", people: [] });
  const again = JSON.parse(await readFile(join(bundle.folder, "share.json"), "utf8"));
  assert.equal(again.createdAt, record.createdAt);
  assert.equal(again.revisions.length, 2);
});

test("the LAN link enforces view, comment and edit per person, and an edit lands in the file", async (t) => {
  const { store, scope, project } = await fixture(t);
  const started = await store.startDesignShare!({
    ...scope,
    designPath: join(project, "design/prototype-1.html"),
    access: "comment",
    author: "Owner",
    people: [
      { name: "Cara", access: "view" },
      { name: "Ann", access: "comment" },
      { name: "Bo", access: "edit" },
    ],
  });
  t.after(() => store.designShareStop!({ ...scope, shareId: started.shareId }).catch(() => undefined));
  assert.equal(started.people.length, 3);
  assert.ok(started.url.startsWith("http://"));
  const [cara, ann, bo] = started.people;
  const call = (person: { url: string }, route = "", init?: RequestInit) => {
    const url = new URL(person.url);
    if (route) url.pathname = `${url.pathname}/${route}`;
    return fetch(url, { ...init, signal: AbortSignal.timeout(5_000) });
  };

  const viewed = await call(cara!);
  assert.equal(viewed.status, 200);
  assert.match(await viewed.text(), /Cara/u);
  const wrong = await fetch(`${started.url}?t=${"0".repeat(32)}`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(wrong.status, 403);

  const caraComment = await call(cara!, "comment", { method: "POST", headers: { "content-type": "application/json", "x-design-token": new URL(cara!.url).searchParams.get("t")! }, body: JSON.stringify({ text: "Nice" }) });
  assert.equal(caraComment.status, 403, "a view link cannot comment");

  const annComment = await call(ann!, "comment", { method: "POST", headers: { "content-type": "application/json", "x-design-token": new URL(ann!.url).searchParams.get("t")! }, body: JSON.stringify({ text: "Make the headline larger", element: "#hero" }) });
  assert.equal(annComment.status, 200);
  const annChat = await call(ann!, "chat", { method: "POST", headers: { "content-type": "application/json", "x-design-token": new URL(ann!.url).searchParams.get("t")! }, body: JSON.stringify({ text: "Please warm the accent." }) });
  assert.equal(annChat.status, 200);
  let state = await store.designShareState!({ ...scope, shareId: started.shareId });
  assert.ok(state.thread.some((message) => message.author === "Ann" && message.text === "Make the headline larger"));
  assert.equal(state.thread.filter((message) => message.kind === "chat").length, 1);

  const annEdit = await call(ann!, "edit", { method: "POST", headers: { "content-type": "application/json", "x-design-token": new URL(ann!.url).searchParams.get("t")! }, body: JSON.stringify({ html: DESIGN, expectedSha256: state.designSha256 }) });
  assert.equal(annEdit.status, 403, "a comment link cannot edit");

  const stale = await call(bo!, "edit", { method: "POST", headers: { "content-type": "application/json", "x-design-token": new URL(bo!.url).searchParams.get("t")! }, body: JSON.stringify({ html: DESIGN, expectedSha256: "0".repeat(64) }) });
  assert.equal(stale.status, 409, "a stale edit is refused");

  const edited = DESIGN.replace("Sunrise Bakery", "Moonrise Bakery");
  const boEdit = await call(bo!, "edit", { method: "POST", headers: { "content-type": "application/json", "x-design-token": new URL(bo!.url).searchParams.get("t")! }, body: JSON.stringify({ html: edited, expectedSha256: state.designSha256 }) });
  assert.equal(boEdit.status, 200);
  assert.match(await readFile(join(project, "design/prototype-1.html"), "utf8"), /Moonrise Bakery/u);
  const revisionRecord = JSON.parse(await readFile(join(project, "design/share/prototype-1/share.json"), "utf8"));
  assert.ok(revisionRecord.revisions.some((revision: { author: string; kind: string }) => revision.author === "Bo" && revision.kind === "share-edit"), "the LAN edit is in the bundle's revisions");
  state = await store.designShareState!({ ...scope, shareId: started.shareId });
  assert.ok(state.thread.some((message) => message.author === "Bo" && /revision/u.test(message.text)));

  await store.designSharePost!({ ...scope, shareId: started.shareId, author: "agent", text: "I warmed the accent and kept the layout." });
  state = await store.designShareState!({ ...scope, shareId: started.shareId });
  assert.ok(state.thread.some((message) => message.access === "agent" && /warmed/u.test(message.text)));
  await store.designShareStop!({ ...scope, shareId: started.shareId });
  await assert.rejects(call(cara!).then((response) => response.text()), /fetch failed|ECONNREFUSED|connect/u);
});

function storedZip(entries: Array<[string, string]>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const data = Buffer.from(text, "utf8");
    const nameBytes = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function tinyPng(): Buffer {
  const width = 2;
  const height = 2;
  const raw = Buffer.from([0, 255, 102, 0, 255, 102, 0, 0, 51, 102, 255, 0, 51, 102]);
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const name = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([name, data])) >>> 0);
    return Buffer.concat([length, name, data, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

test("logos, palettes, decks and design files are read by the binary source readers", () => {
  const png = pngColors(new Uint8Array(tinyPng()));
  assert.ok(png.colors.includes("#f86000"), `PNG colours: ${png.colors}`);
  const aco = Buffer.alloc(4 + 20);
  aco.writeUInt16BE(1, 0);
  aco.writeUInt16BE(2, 2);
  for (const [index, [r, g, b]] of [[0, 128, 96], [204, 34, 51]].entries()) {
    const at = 4 + index * 10;
    aco.writeUInt16BE(0, at);
    aco.writeUInt16BE(r! * 257, at + 2);
    aco.writeUInt16BE(g! * 257, at + 4);
    aco.writeUInt16BE(b! * 257, at + 6);
  }
  assert.deepEqual(acoColors(new Uint8Array(aco)), ["#008060", "#cc2233"]);
  const deck = binarySourceFinding("decks/pitch.pptx", new Uint8Array(storedZip([["ppt/theme/theme1.xml", '<a:srgbClr val="B45309"/><a:latin typeface="Fraunces"/>']])));
  assert.deepEqual(deck.colors, ["#b45309"]);
  assert.deepEqual(deck.fonts, ["Fraunces"]);
  const sketch = binarySourceFinding("designs/brand.sketch", new Uint8Array(storedZip([["pages/page1.json", JSON.stringify({ _class: "color", red: 0.18, green: 0.54, blue: 0.34, alpha: 1 })]])));
  assert.deepEqual(sketch.colors, ["#2e8a57"]);
});
test("a design that links a local design-system stylesheet is shared with the styles inlined", async (t) => {
  const { store, scope, project } = await fixture(t);
  const systemDir = join(project, "design/design-systems/brand@1.0.0");
  await mkdir(systemDir, { recursive: true });
  await writeFile(join(systemDir, "tokens.css"), ":root { --ds-color-accent: #3366ff; }\n");
  const linked = DESIGN.replace("</head>", '<link rel="stylesheet" href="design-systems/brand@1.0.0/tokens.css"></head>');
  await writeFile(join(project, "design/prototype-1.html"), linked);
  const bundle = await store.writeDesignShareBundle!({ ...scope, designPath: join(project, "design/prototype-1.html"), access: "view", author: "Ann" });
  const html = await readFile(join(bundle.folder, "index.html"), "utf8");
  assert.match(html, /<style data-from="design-systems\/brand@1\.0\.0\/tokens\.css">/u);
  assert.match(html, /--ds-color-accent: #3366ff;/u);
  assert.doesNotMatch(html, /<link rel="stylesheet"/u);
});

