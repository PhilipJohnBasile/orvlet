// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A level editor generated for one engine's own format (specs/game-engine-mode.md, "Game tools for
// the agent", row 2877). The Swift tile engine gets a tilemap editor for its OLVL binary; the C++
// flight engine gets a field editor for its OFLD bodies — different pages for different formats,
// both served on loopback with one token per session like the shared editor. A save is accepted
// only after the engine's own --check-level / --check-field accepts the exact bytes, so what the
// editor writes is always what the game can load.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { checkNativeLevel, decodeOlvl, encodeOlvl, type NativeEngineDesign, type SwiftLevelData } from "./nativeEngine.js";

const MAX_BODY = 2 * 1024 * 1024;
// Pending IO only: the level file remains the sole accepted state. Entries leave when work ends.
const pendingSaves = new Map<string, Promise<void>>();

async function serializeSave<T>(target: string, save: () => Promise<T>): Promise<T> {
  const operation = (pendingSaves.get(target) ?? Promise.resolve()).then(save);
  const settled = operation.then(() => undefined, () => undefined);
  pendingSaves.set(target, settled);
  try {
    return await operation;
  } finally {
    if (pendingSaves.get(target) === settled) pendingSaves.delete(target);
  }
}

export interface EngineEditorServer {
  url: string;
  format: "OLVL" | "OFLD";
  levelPath: string;
  close(): Promise<void>;
}

export interface OfldFieldData {
  length: number;
  bodies: { kind: number; x: number; y: number; z: number; radius: number; spin: number }[];
}

/** Encodes an OFLD 1 field exactly as the generated C++ engine decodes it. */
export function encodeOfld(field: OfldFieldData): Buffer {
  const out = Buffer.alloc(16 + field.bodies.length * 24);
  out.write("OFLD", 0, "ascii");
  out.writeUInt32LE(1, 4);
  out.writeFloatLE(field.length, 8);
  out.writeUInt32LE(field.bodies.length, 12);
  field.bodies.forEach((body, index) => {
    const at = 16 + index * 24;
    out[at] = body.kind;
    out.writeFloatLE(body.x, at + 4);
    out.writeFloatLE(body.y, at + 8);
    out.writeFloatLE(body.z, at + 12);
    out.writeFloatLE(body.radius, at + 16);
    out.writeFloatLE(body.spin, at + 20);
  });
  return out;
}

/** Decodes an OFLD 1 field; throws on anything the engine would refuse. */
export function decodeOfld(bytes: Buffer): OfldFieldData {
  if (bytes.length < 16 || bytes.subarray(0, 4).toString("ascii") !== "OFLD") throw new Error("Not an OFLD field file.");
  if (bytes.readUInt32LE(4) !== 1) throw new Error("This engine reads OFLD version 1 only.");
  const length = bytes.readFloatLE(8);
  const count = bytes.readUInt32LE(12);
  if (bytes.length !== 16 + count * 24) throw new Error("The field file does not add up.");
  const bodies: OfldFieldData["bodies"] = [];
  for (let i = 0; i < count; i += 1) {
    const at = 16 + i * 24;
    const kind = bytes[at]!;
    if (kind !== 1 && kind !== 2) throw new Error(`The field has an unknown body kind ${kind}.`);
    bodies.push({ kind, x: bytes.readFloatLE(at + 4), y: bytes.readFloatLE(at + 8), z: bytes.readFloatLE(at + 12), radius: bytes.readFloatLE(at + 16), spin: bytes.readFloatLE(at + 20) });
  }
  return { length, bodies };
}

/** What the generated editor is shaped by: the format and its vocabulary, from the engine design. */
export function editorSpecFor(design: NativeEngineDesign): { format: "OLVL" | "OFLD"; levelFile: string } {
  return design.language === "swift" ? { format: "OLVL", levelFile: "assets/level-1.lvl" } : { format: "OFLD", levelFile: "assets/field-1.fld" };
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY) throw new Error("The editor request body is too large.");
    chunks.push(buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(JSON.stringify(body));
}

/**
 * Saves an edited level in the engine's format. The bytes go to a scratch file first and are
 * moved into place only when the engine's own checker accepts them.
 */
export async function saveEngineLevel(engineDir: string, design: NativeEngineDesign, model: unknown): Promise<Record<string, unknown>> {
  const spec = editorSpecFor(design);
  const target = resolve(engineDir, ...spec.levelFile.split("/"));
  const bytes = spec.format === "OLVL" ? encodeOlvl(model as SwiftLevelData) : encodeOfld(model as OfldFieldData);
  return serializeSave(target, async () => {
    const scratch = `${target}.check.${randomBytes(16).toString("hex")}`;
    const file = await open(scratch, "wx", 0o600);
    try {
      await file.writeFile(bytes);
      await file.close();
      const check = await checkNativeLevel(engineDir, scratch);
      await rename(scratch, target);
      return check;
    } finally {
      await file.close().catch(() => undefined);
      await rm(scratch, { force: true }).catch(() => undefined);
    }
  });
}

/** Starts the generated editor for one scaffolded engine on loopback with a per-session token. */
export async function startEngineEditorServer(engineDir: string): Promise<EngineEditorServer> {
  const design = JSON.parse(await readFile(join(engineDir, "engine-design.json"), "utf8")) as NativeEngineDesign;
  const spec = editorSpecFor(design);
  const levelPath = join(engineDir, ...spec.levelFile.split("/"));
  const page = spec.format === "OLVL" ? olvlEditorPage(design.title) : ofldEditorPage(design.title);
  const token = randomBytes(16).toString("hex");
  const prefix = `/r/${token}`;
  const server: Server = createServer((request, response) => {
    void (async () => {
      try {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        if (!url.pathname.startsWith(`${prefix}/`)) {
          json(response, 403, { error: "This editor belongs to another engine." });
          return;
        }
        const rest = url.pathname.slice(prefix.length);
        if (rest === "/api/level") {
          if (request.method === "GET") {
            const bytes = await readFile(levelPath);
            json(response, 200, { format: spec.format, model: spec.format === "OLVL" ? decodeOlvl(bytes) : decodeOfld(bytes) });
            return;
          }
          if (request.method === "POST") {
            const body = (await readBody(request)) as { model?: unknown } | null;
            if (!body || typeof body !== "object" || !("model" in body)) throw new Error("A save needs a level model.");
            const check = await saveEngineLevel(engineDir, design, body.model);
            json(response, 200, { ok: true, check });
            return;
          }
        }
        if ((request.method === "GET" || request.method === "HEAD") && (rest === "/" || rest === "/index.html")) {
          response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
          response.end(request.method === "HEAD" ? undefined : page);
          return;
        }
        json(response, 404, { error: "Not found." });
      } catch (error) {
        json(response, 400, { error: error instanceof Error ? error.message : "The editor request failed." });
      }
    })();
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}${prefix}/index.html`,
    format: spec.format,
    levelPath,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The generated editor pages. Plain canvas pages with no dependency; each speaks only /api/level.
// ---------------------------------------------------------------------------------------------------------------

const PAGE_STYLE = "body{font:13px system-ui;margin:12px;background:#14181d;color:#d8dde3}button{margin:2px;padding:4px 8px}canvas{border:1px solid #3a424c;image-rendering:pixelated}.on{background:#2f6b3a;color:#fff}#status{margin:8px 0;min-height:18px}";

function olvlEditorPage(title: string): string {
  return [
    "<!doctype html><html><head><meta charset=\"utf-8\"><title>" + title + " level editor (OLVL)</title><style>" + PAGE_STYLE + "</style></head><body>",
    "<h3>" + title + " — tilemap editor (OLVL 1, this engine's own format)</h3>",
    "<div id=\"palette\"></div>",
    "<div><button id=\"narrow\">Narrower</button><button id=\"widen\">Wider</button><button id=\"save\">Save level</button> <span id=\"size\"></span></div>",
    "<div id=\"status\">Loading...</div><canvas id=\"grid\" width=\"1280\" height=\"192\"></canvas>",
    "<p>Paint tiles with the mouse. Gem, Goal and Walker place entities (click again to remove). Spawn sets the start. A save runs the engine's own level check first.</p>",
    "<script>",
    "var saveBusy=false;",
    "var model=null, tool=1, down=false;",
    "var TOOLS=[[0,'Empty','#1a2027'],[1,'Ground','#6ab04c'],[2,'Brick','#aa5a3c'],[3,'Ledge','#c8aa6e'],[4,'Spike','#dcdce6'],[11,'Gem','#ffdc3c'],[12,'Goal','#5ae68c'],[13,'Walker','#b45ae6'],[19,'Spawn','#5aa0e6']];",
    "var palette=document.getElementById('palette');",
    "TOOLS.forEach(function(t){var b=document.createElement('button');b.textContent=t[1];b.dataset.tool=t[0];b.onclick=function(){tool=t[0];mark()};palette.appendChild(b)});",
    "function mark(){Array.prototype.forEach.call(palette.children,function(b){b.className=Number(b.dataset.tool)===tool?'on':''})}",
    "function cell(){return 1280/model.width}",
    "function draw(){var c=document.getElementById('grid'),g=c.getContext('2d'),s=cell();g.fillStyle='#87b7e8';g.fillRect(0,0,1280,192);",
    "model.tiles.forEach(function(t,i){if(!t)return;var x=(i%model.width)*s,y=Math.floor(i/model.width)*16;g.fillStyle=TOOLS[t][2];g.fillRect(x,y,s,16)});",
    "model.entities.forEach(function(e){g.fillStyle=e.kind===1?'#ffdc3c':e.kind===2?'#5ae68c':'#b45ae6';g.beginPath();g.arc(e.x/16*s+s/2,e.y+8,6,0,7);g.fill()});",
    "g.strokeStyle='#5aa0e6';g.strokeRect(model.spawnX/16*s+1,model.spawnY+1,s-2,14);",
    "document.getElementById('size').textContent=model.width+' x '+model.height+' tiles, '+model.entities.length+' entities'}",
    "function paint(cx,cy){var s=cell(),tx=Math.floor(cx/s),ty=Math.floor(cy/16);if(tx<0||ty<0||tx>=model.width||ty>=model.height)return;",
    "if(tool<10){model.tiles[ty*model.width+tx]=tool}",
    "else if(tool===19){model.spawnX=tx*16;model.spawnY=ty*16}",
    "else{var kind=tool-10,at=-1;model.entities.forEach(function(e,i){if(Math.floor(e.x/16)===tx&&Math.floor(e.y/16)===ty)at=i});",
    "if(at>=0)model.entities.splice(at,1);else model.entities.push({kind:kind,parameter:0,x:tx*16,y:ty*16})}draw()}",
    "var grid=document.getElementById('grid');",
    "grid.addEventListener('mousedown',function(e){down=true;paint(e.offsetX,e.offsetY)});",
    "grid.addEventListener('mousemove',function(e){if(down&&tool<10)paint(e.offsetX,e.offsetY)});",
    "addEventListener('mouseup',function(){down=false});",
    "function resize(d){var w=Math.max(20,Math.min(256,model.width+d));if(w===model.width)return;var tiles=[];",
    "for(var y=0;y<model.height;y++)for(var x=0;x<w;x++)tiles.push(x<model.width?model.tiles[y*model.width+x]:0);model.tiles=tiles;model.width=w;draw()}",
    "document.getElementById('narrow').onclick=function(){resize(-4)};",
    "document.getElementById('widen').onclick=function(){resize(4)};",
    "document.getElementById('save').onclick=function(){if(saveBusy)return;saveBusy=true;var button=document.getElementById('save');button.disabled=true;document.getElementById('status').textContent='Saving (the engine checks the bytes first)...';",
    "fetch('api/level',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:model})}).then(function(r){return r.json()}).then(function(j){",
    "document.getElementById('status').textContent=j.ok?('Saved. Engine check: '+JSON.stringify(j.check)):('Refused: '+(j.error||'unknown'))}).catch(function(e){document.getElementById('status').textContent='Save failed: '+e}).finally(function(){saveBusy=false;button.disabled=false})};",
    "fetch('api/level').then(function(r){return r.json()}).then(function(j){model=j.model;mark();draw();document.getElementById('status').textContent='Loaded '+j.format+' level.'});",
    "</script></body></html>",
  ].join("\n");
}

function ofldEditorPage(title: string): string {
  return [
    "<!doctype html><html><head><meta charset=\"utf-8\"><title>" + title + " field editor (OFLD)</title><style>" + PAGE_STYLE + "</style></head><body>",
    "<h3>" + title + " — flight field editor (OFLD 1, this engine's own format)</h3>",
    "<div><button id=\"addRock\">Add asteroid</button><button id=\"addGate\">Add gate</button><button id=\"remove\">Remove selected</button>",
    " radius <input id=\"radius\" type=\"range\" min=\"1\" max=\"10\" step=\"0.5\" value=\"3\"> <button id=\"save\">Save field</button> <span id=\"size\"></span></div>",
    "<div id=\"status\">Loading...</div><canvas id=\"field\" width=\"480\" height=\"720\"></canvas>",
    "<p>Top-down: horizontal is the flight corridor (x), vertical is distance flown (top is the start). Drag a body to move it; green rings are gates. A save runs the engine's own field check first.</p>",
    "<script>",
    "var saveBusy=false;",
    "var model=null,sel=-1,drag=false;",
    "function sx(x){return (x+32)/64*480} function sz(z){return (-z)/model.length*720}",
    "function wx(px){return px/480*64-32} function wz(py){return -py/720*model.length}",
    "function draw(){var c=document.getElementById('field'),g=c.getContext('2d');g.fillStyle='#0a0d19';g.fillRect(0,0,480,720);",
    "model.bodies.forEach(function(b,i){var x=sx(b.x),y=sz(b.z),r=Math.max(3,b.radius/64*480);",
    "g.strokeStyle=i===sel?'#ffffff':b.kind===2?'#5ae68c':'#8a7d6b';g.fillStyle=b.kind===2?'rgba(90,230,140,0.15)':'#5d5348';",
    "g.beginPath();g.arc(x,y,r,0,7);g.fill();g.stroke()});",
    "document.getElementById('size').textContent=model.bodies.length+' bodies over '+Math.round(model.length)+' m'}",
    "function pick(px,py){var best=-1,bd=1e9;model.bodies.forEach(function(b,i){var dx=sx(b.x)-px,dy=sz(b.z)-py,d=dx*dx+dy*dy;if(d<bd){bd=d;best=i}});return bd<900?best:-1}",
    "var cv=document.getElementById('field');",
    "cv.addEventListener('mousedown',function(e){sel=pick(e.offsetX,e.offsetY);drag=sel>=0;if(sel>=0)document.getElementById('radius').value=model.bodies[sel].radius;draw()});",
    "cv.addEventListener('mousemove',function(e){if(!drag||sel<0)return;var b=model.bodies[sel];b.x=wx(e.offsetX);b.z=wz(e.offsetY);draw()});",
    "addEventListener('mouseup',function(){drag=false});",
    "document.getElementById('radius').addEventListener('input',function(e){if(sel>=0){model.bodies[sel].radius=Number(e.target.value);draw()}});",
    "document.getElementById('addRock').onclick=function(){model.bodies.push({kind:1,x:0,y:0,z:-model.length/2,radius:3,spin:0});sel=model.bodies.length-1;draw()};",
    "document.getElementById('addGate').onclick=function(){model.bodies.push({kind:2,x:0,y:0,z:-model.length/2,radius:7,spin:0});sel=model.bodies.length-1;draw()};",
    "document.getElementById('remove').onclick=function(){if(sel>=0){model.bodies.splice(sel,1);sel=-1;draw()}};",
    "document.getElementById('save').onclick=function(){if(saveBusy)return;saveBusy=true;var button=document.getElementById('save');button.disabled=true;document.getElementById('status').textContent='Saving (the engine checks the bytes first)...';",
    "fetch('api/level',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:model})}).then(function(r){return r.json()}).then(function(j){",
    "document.getElementById('status').textContent=j.ok?('Saved. Engine check: '+JSON.stringify(j.check)):('Refused: '+(j.error||'unknown'))}).catch(function(e){document.getElementById('status').textContent='Save failed: '+e}).finally(function(){saveBusy=false;button.disabled=false})};",
    "fetch('api/level').then(function(r){return r.json()}).then(function(j){model=j.model;draw();document.getElementById('status').textContent='Loaded '+j.format+' field.'});",
    "</script></body></html>",
  ].join("\n");
}
