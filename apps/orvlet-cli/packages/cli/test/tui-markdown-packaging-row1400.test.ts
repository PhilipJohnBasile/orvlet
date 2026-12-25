import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import ts from "typescript";
import { JSDOM } from "jsdom";
import { renderMermaidToSvg } from "@orvlet/shared/native-syntax";
import { TUI_RASTER_VERSION, getTuiMarkdownRasterAssetManifestUrl } from "@orvlet/tui";
import { readMarkdownAssets } from "../src/tui-markdown-rasterizer.js";
// These production packaging helpers perform local file work only; no bundler/browser is invoked.
import { writeRendererManifest, collectRendererLicenses } from "../../tui/scripts/build.mjs";
import { stageSeaPackageAssets } from "../scripts/sea-workspace-package-assets.mjs";
async function fixture() {
  const directory=await mkdtemp(join(tmpdir(),"orvlet-row1400-assets-"));
  await mkdir(join(directory,"fonts"));
  for(const [path,body] of [["index.html","<div id=render></div>"],["browser.js","trusted();"],["browser.css","@font-face{}"],["fonts/math.woff2","font-fixture"]]) {
    await writeFile(join(directory,path),body);
  }
  const notices=new Map([["fixture@1",[{name:"LICENSE",bytes:Buffer.from("MIT fixture notice")}]]]);
  await writeRendererManifest(directory,notices);
  return {directory,url:pathToFileURL(join(directory,"manifest.json"))};
}
test("ordinary public asset location, hashed CSS/fonts/notices and SEA staged bytes preserve one manifest", async () => {
  assert.ok(getTuiMarkdownRasterAssetManifestUrl().pathname.endsWith("/markdown-renderer/manifest.json"));
  const f=await fixture();
  try {
    const assets=await readMarkdownAssets(f.url,TUI_RASTER_VERSION);
    assert.ok(assets.has("/fonts/math.woff2"));assert.match(Buffer.from(assets.get("/licenses/NOTICE.txt")!.bytes).toString(),/MIT fixture notice/u);
    const manifest=JSON.parse(await readFile(f.url,"utf8"));
    const staged=await stageSeaPackageAssets({workspacePackage:true,stagingDirectory:join(f.directory,"staging"),assetPrefix:"orvlet-tui-runtime/",
      packageFiles:[...manifest.files.map((file:{path:string})=>({sourcePath:join(f.directory,file.path),assetPath:"node_modules/@orvlet/tui/dist/markdown-renderer/"+file.path})),
        {sourcePath:join(f.directory,"manifest.json"),assetPath:"node_modules/@orvlet/tui/dist/markdown-renderer/manifest.json"}]});
    assert.equal(staged.files.length,manifest.files.length+1);
    const keys=Object.keys(staged.assets);
    assert.ok(keys.some(key=>key.endsWith("/fonts/math.woff2")));
    assert.ok(keys.some(key=>key.endsWith("/licenses/NOTICE.txt")));
  } finally {await rm(f.directory,{recursive:true,force:true});}
});
test("asset mutation, missing file, symlink and traversal all fail closed", async () => {
  for(const change of ["hash","missing","symlink","traversal"]) {
    const f=await fixture();
    try {
      if(change==="hash")await writeFile(join(f.directory,"browser.js"),"mutation();");
      if(change==="missing")await rm(join(f.directory,"browser.css"));
      if(change==="symlink"){await rm(join(f.directory,"browser.js"));await symlink(join(f.directory,"index.html"),join(f.directory,"browser.js"));}
      if(change==="traversal"){const manifest=JSON.parse(await readFile(f.url,"utf8"));manifest.files[0].path="../escape.js";await writeFile(f.url,JSON.stringify(manifest));}
      await assert.rejects(readMarkdownAssets(f.url,TUI_RASTER_VERSION));
    } finally {await rm(f.directory,{recursive:true,force:true});}
  }
});
test("license collection records every installed renderer dependency and fails on incomplete notices", async () => {
  const directory=await mkdtemp(join(tmpdir(),"orvlet-row1400-license-"));
  try {
    for(const [name,version] of [["mermaid","11.14.0"],["katex","0.16.45"]]){
      await mkdir(join(directory,name));await writeFile(join(directory,name,"package.json"),JSON.stringify({name,version}));
      await writeFile(join(directory,name,"index.js"),"export {}");await writeFile(join(directory,name,"LICENSE"),"MIT "+name);
    }
    const inputs=["mermaid/index.js","katex/index.js"];
    assert.equal((await collectRendererLicenses([],directory)).size,0);
    await mkdir(join(directory,"node_modules","orphan"),{recursive:true});
    await writeFile(join(directory,"node_modules","orphan","index.js"),"export {}");
    await assert.rejects(collectRendererLicenses(["node_modules/orphan/index.js"],directory),/Unidentified renderer dependency/u);
    const licenses=await collectRendererLicenses(inputs,directory);
    assert.deepEqual(Array.from(licenses.keys()).sort(), ["katex@0.16.45", "mermaid@11.14.0"]);
    await rm(join(directory,"katex/LICENSE"));await assert.rejects(collectRendererLicenses(inputs,directory),/no redistribution notice/u);
  } finally {await rm(directory,{recursive:true,force:true});}
});

async function actualSvgGuard() {
  const page = new URL("../../tui/src/markdown-renderer-page.ts", import.meta.url);
  const source = await readFile(page, "utf8");
  const parsed = ts.createSourceFile(page.pathname, source, ts.ScriptTarget.Latest, true);
  const declaration = parsed.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "admitSvg");
  assert.ok(declaration, "the actual production SVG guard must remain present");
  const dom = new JSDOM("<!doctype html><div></div>");
  // Evaluate the exact trusted production declaration, never an admission helper mirror or user SVG.
  const admit = new Function("DOMParser", "document", stripTypeScriptTypes(declaration.getText(parsed))
    + "\nreturn admitSvg;")(dom.window.DOMParser, dom.window.document) as (svg: string) => SVGElement;
  return { admit, close: () => dom.window.close() };
}

test("actual SVG guard admits native diagram output and true local fragments", async () => {
  const diagram = renderMermaidToSvg("test_layout", "graph TD\nA[Start] --> B[Finish]");
  const guard = await actualSvgGuard();
  try {
    const actual = guard.admit(diagram.svg);
    assert.equal(actual.namespaceURI, "http://www.w3.org/2000/svg");
    assert.match(actual.textContent ?? "", /Start/u);
    assert.match(actual.textContent ?? "", /Finish/u);
    assert.ok(actual.querySelector("path, line"));
    for (const reference of ["url(#arrow)", "url( '#arrow' )", 'url( "#arrow" )']) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg"><defs><marker id="arrow"/></defs><path style="marker-end:${reference.replaceAll('"', '&quot;')}"/></svg>`;
      const admitted = guard.admit(svg);
      assert.equal(admitted.namespaceURI, "http://www.w3.org/2000/svg");
      assert.ok(admitted.querySelector("path"));
    }
    assert.doesNotThrow(() => guard.admit('<svg><path d="M0 0L1 1"/></svg>'));
    assert.doesNotThrow(() => guard.admit('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><style>.edge{marker-end:url(\'#arrow\')}</style><path xlink:href="#arrow"/></svg>'));
  } finally { guard.close(); }
});

test("actual SVG guard still rejects external, escaped, malformed and executable references", async () => {
  const guard = await actualSvgGuard();
  try {
    for (const svg of [
      '<svg xmlns="https://example.org/not-svg"/>', '<svg xmlns:custom="http://www.w3.org/2000/svg"/>',
      '<svg><script>alert(1)</script></svg>', '<svg><foreignObject/></svg>',
      '<svg><path onclick="alert(1)"/></svg>', '<svg><image href="https://example.org/x"/></svg>',
      '<svg><path href="https://example.org/x#arrow"/></svg>', '<svg><path href="#arrow with space"/></svg>',
      '<svg><path style="marker-end:url(https://example.org/x)"/></svg>',
      '<svg><path style="marker-end:url(\'#arrow)"/></svg>', '<svg><path style="marker-end:url(#arrow"/></svg>',
      '<svg><path style="marker-end:url(\\23 arrow)"/></svg>', '<svg><path style="marker-end:u\\72l(#arrow)"/></svg>',
      '<svg><style>@import "https://example.org/x";</style></svg>',
      '<svg xml:base="https://example.org/x"><path style="marker-end:url(#arrow)"/></svg>',
    ]) assert.throws(() => guard.admit(svg), /invalid-source/u);
  } finally { guard.close(); }
});
