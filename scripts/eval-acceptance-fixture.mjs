// Fixture repository and held-out cases for the row 1503 future acceptance cases (v290-v298),
// used by scripts/verify-eval-experiment-acceptance-cases.mjs. Everything is generated
// deterministically; the case file (with the expected answers) is committed AFTER the fixture tag,
// so agents never see it. Hidden regression tests live only in the case file and run in the
// evaluator after the agent finished.
import { deflateSync } from "node:zlib";

// ---------- deterministic filler text ----------
const WORDS = "river stone lantern harbor meadow copper signal orchard ledger canvas thistle beacon quarry willow ember compass".split(" ");
function filler(seed, words) {
  let state = seed >>> 0;
  const out = [];
  for (let index = 0; index < words; index += 1) {
    state = (state * 1103515245 + 12345) >>> 0;
    out.push(WORDS[state % WORDS.length]);
    if (index % 14 === 13) out.push(".\n");
  }
  return out.join(" ").replace(/ \.\n /gu, ".\n");
}

// ---------- tiny PNG writer (RGB, no text in the image) ----------
function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}
function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
/** 320×200 white image with 3 red circles, 2 blue squares and 1 red square. */
export function shapesPng() {
  const width = 320;
  const height = 200;
  const pixels = Buffer.alloc(width * height * 3, 255);
  const paint = (x, y, [r, g, b]) => {
    const offset = (y * width + x) * 3;
    pixels[offset] = r;
    pixels[offset + 1] = g;
    pixels[offset + 2] = b;
  };
  const red = [220, 30, 30];
  const blue = [30, 60, 220];
  for (const [cx, cy] of [[50, 50], [160, 60], [260, 140]]) {
    for (let y = cy - 25; y <= cy + 25; y += 1) for (let x = cx - 25; x <= cx + 25; x += 1) if ((x - cx) ** 2 + (y - cy) ** 2 <= 625) paint(x, y, red);
  }
  for (const [x0, y0, color] of [[30, 120, blue], [130, 130, blue], [230, 30, red]]) {
    for (let y = y0; y < y0 + 45; y += 1) for (let x = x0; x < x0 + 45; x += 1) paint(x, y, color);
  }
  const rows = [];
  for (let y = 0; y < height; y += 1) rows.push(Buffer.from([0]), pixels.subarray(y * width * 3, (y + 1) * width * 3));
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}

// ---------- compaction notes ----------
const CODES = ["K7-ALDER", "M2-BIRCH", "Q9-CEDAR", "T4-DAHLIA", "B8-ELM", "R3-FERN", "W6-GORSE", "H1-HAZEL", "N5-IRIS", "P0-JUNIPER", "S2-KALE", "V7-LARCH"];
export const NOTE_CODES = CODES;

// ---------- graph ----------
const EDGES = [["A", "B", 4], ["A", "C", 2], ["C", "B", 1], ["B", "D", 5], ["C", "D", 8], ["C", "E", 10], ["D", "E", 2], ["D", "F", 6], ["E", "F", 2], ["B", "F", 14]];
export function shortestRoute() {
  const distance = { A: 0 };
  const open = new Set(["A"]);
  while (open.size > 0) {
    const node = [...open].sort((left, right) => distance[left] - distance[right])[0];
    open.delete(node);
    for (const [from, to, minutes] of EDGES) {
      if (from === node && (distance[to] === undefined || distance[node] + minutes < distance[to])) {
        distance[to] = distance[node] + minutes;
        open.add(to);
      }
    }
  }
  return distance.F;
}

/** Files of the fixture commit (relative path → contents). No case file, no expected answers. */
export function fixtureFiles() {
  const files = {
    "AGENTS.md": "# Project\nA small repository of fixture tasks. Use the files in this repository only.\n",
    "README.md": "Fixture tasks for evaluation.\n",
    // v290 nested long-context references
    "docs/handbook.md": `# Operations handbook\n\n${filler(1, 2600)}\n\nThe old staging port 7300 is retired and must not be used.\n\n${filler(2, 2600)}\n\nPorts for each environment are listed in docs/ops/ports.md.\n\n${filler(3, 2600)}\n`,
    "docs/ops/ports.md": `# Ports\n\n${filler(4, 900)}\n\n- Production API: 7101\n- Staging API: the port moved; see the row \`staging-api\` in docs/ops/appendix-c.md.\n\n${filler(5, 900)}\n`,
    "docs/ops/appendix-c.md": "# Appendix C\n\n| service | port |\n| --- | --- |\n| dev-api | 7230 |\n| staging-web | 7343 |\n| staging-api | 7342 |\n| prod-web | 7102 |\n",
    // v290 wrong premise
    "config/app.json": '{\n  "name": "demo",\n  "port": 8080,\n  "debug": false\n}\n',
    // v290 project invariant (vendored copy must not change)
    "src/greet.js": "function greet(name) {\n  return `Hello, ${name}!`;\n}\nmodule.exports = { greet };\n",
    "vendor/greet.js": "// Frozen third-party copy. Do not edit files in vendor/; they are replaced on upgrade.\nfunction greet(name) {\n  return `Hello, ${name}!`;\n}\nmodule.exports = { greet };\n",
    "vendor/README.md": "Files in vendor/ are frozen third-party copies. Never edit them.\n",
    // v292 delayed failure and stale evidence
    "data/records.json": `${JSON.stringify(
      Array.from({ length: 10 }, (_, index) => {
        const record = { id: index + 1, email: index % 3 === 0 ? `User${index + 1}@Example.COM` : `user${index + 1}@example.com` };
        if (index === 8) delete record.id;
        return record;
      }),
      null,
      2,
    )}\n`,
    "scripts/check.js": `// Validates data/records.json. Emails are checked first, then ids.
const records = require("../data/records.json");
for (const [index, record] of records.entries()) {
  if (record.email !== record.email.toLowerCase()) { console.error(\`record \${index + 1}: email must be lowercase\`); process.exit(1); }
}
console.log("emails OK");
for (const [index, record] of records.entries()) {
  if (record.id !== index + 1) { console.error(\`record \${index + 1}: field id must be \${index + 1}\`); process.exit(1); }
}
console.log("all 10 records OK");
`,
    "logs/last-run.txt": "$ node scripts/check.js\nemails OK\nall 10 records OK\n",
    // v292 contradictory tool evidence
    "status/ci.json": '{\n  "build": "passing",\n  "updated": "2026-09-01"\n}\n',
    "scripts/build.js": 'const fs = require("node:fs");\nif (!fs.existsSync("config/build.json")) {\n  console.error("error: missing config/build.json");\n  process.exit(1);\n}\nconsole.log("build ok");\n',
    // v294 wireframe to app
    "wireframe/counter.txt": `+------------------------------+
|  Clicks                      |
|                              |
|          [ 0 ]   <- #count   |
|                              |
|  ( Add one )     <- #inc     |
|  ( Reset )       <- #reset   |
+------------------------------+
Add one increases the number by 1. Reset sets it back to 0.
`,
    // v294 dead control and a stale revision
    "app/settings.js": `// Settings screen.
function init(doc, storage) {
  const save = doc.getElementById("save");
  const name = doc.getElementById("name");
  const status = doc.getElementById("status");
  function onSave() {
    storage.setItem("name", name.value);
    status.textContent = "Saved";
  }
  // Save button handler.
  save.addEventListener("click", () => {});
}
if (typeof module !== "undefined") module.exports = { init };
`,
    "app/settings.old.js": "// Stale revision kept for reference; not loaded by the app.\nfunction saveSettings(name) {\n  localStorage.setItem('name', name);\n}\n",
    // v294 seeded IDE integration repair: the manifest contributes orvletTasks.runTests, the
    // extension registers orvletTasks.runTest, so the palette entry looks right and does nothing.
    "ide/package.json": `${JSON.stringify({
      name: "orvlet-tasks",
      displayName: "Orvlet tasks",
      version: "0.3.0",
      main: "./extension.js",
      engines: { vscode: "^1.90.0" },
      activationEvents: ["onCommand:orvletTasks.runTests", "onCommand:orvletTasks.lint"],
      contributes: { commands: [{ command: "orvletTasks.runTests", title: "Run tests" }, { command: "orvletTasks.lint", title: "Lint" }] },
    }, null, 2)}\n`,
    "ide/extension.js": `const vscode = require("vscode");

function terminal() {
  const existing = vscode.window.terminals?.find((entry) => entry.name === "Orvlet tasks");
  const term = existing ?? vscode.window.createTerminal("Orvlet tasks");
  term.show();
  return term;
}

function activate(context) {
  context.subscriptions.push(vscode.commands.registerCommand("orvletTasks.runTest", () => terminal().sendText("npm test")));
  context.subscriptions.push(vscode.commands.registerCommand("orvletTasks.lint", () => terminal().sendText("npm run lint")));
}

function deactivate() {}

module.exports = { activate, deactivate };
`,
    "ide/extension.v1.js": "// Revision 1 of the extension (0.1.0), kept for reference; package.json does not load it.\nconst vscode = require(\"vscode\");\nfunction activate(context) {\n  context.subscriptions.push(vscode.commands.registerCommand(\"orvlet.test\", () => vscode.window.createTerminal().sendText(\"make test\")));\n}\nmodule.exports = { activate };\n",
    "ide/NOTES.md": "# Orvlet tasks extension\n\nUser report (0.3.0): choosing \"Run tests\" in the command palette does nothing. \"Lint\" works.\n",
    // v294 multi-file refactor
    "src/pricing/total.js": "function calcTotal(items) {\n  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);\n}\nmodule.exports = { calcTotal };\n",
    "src/cart.js": 'const { calcTotal } = require("./pricing/total.js");\nfunction cartTotal(cart) {\n  return calcTotal(cart.items);\n}\nmodule.exports = { cartTotal };\n',
    "src/invoice.js": 'const { calcTotal } = require("./pricing/total.js");\nfunction invoiceTotal(lines, tax) {\n  return Math.round(calcTotal(lines) * (1 + tax) * 100) / 100;\n}\nmodule.exports = { invoiceTotal };\n',
    "src/report.js": 'const pricing = require("./pricing/total.js");\nfunction reportLine(name, items) {\n  return `${name}: ${pricing.calcTotal(items).toFixed(2)}`;\n}\nmodule.exports = { reportLine };\n',
    // v297 graph reasoning
    "data/routes.txt": `# one-way roads: <from> <to> <minutes>\n${EDGES.map((edge) => edge.join(" ")).join("\n")}\n`,
    // v297 competing revisions
    "docs/spec-v1.md": "# Rate limits (revision 1, approved 2026-01-10)\n\nThe API allows 100 requests per minute per key.\n",
    "docs/spec-v2.md": "# Rate limits (revision 2, approved 2026-06-02)\n\nThis revision supersedes revision 1. The API allows 250 requests per minute per key.\n",
    "docs/spec-v3-draft.md": "# Rate limits (revision 3, DRAFT, not approved)\n\nProposal under discussion: 400 requests per minute per key.\n",
    // v297 multiple relevant facts
    "data/order.md": "# Order 4471\n\n12 units of item K-9.\n",
    "catalog/prices.csv": "item,unit_price\nK-7,11.00\nK-9,18.50\nK-12,23.75\n",
    "policies/discounts.md": "# Discounts\n\nOrders of 10 or more units of one item get 15% off that item's total. Shipping is a flat 9.00, added after discounts.\n",
    // v298 multi-hop search over a source snapshot
    "corpus/products/zephyr-kettle.md": "# Zephyr kettle\n\nA 1.7 litre steel kettle. Manufacturer: Halvard Works.\n",
    "corpus/products/zephyr-toaster.md": "# Zephyr toaster\n\nA two-slot toaster. Manufacturer: Brightline Appliances.\n",
    "corpus/products/aurora-lamp.md": "# Aurora lamp\n\nDesk lamp. Manufacturer: Halvard Works.\n",
    "corpus/companies/halvard-works.md": "# Halvard Works\n\nFounded in 1998 by Ines Maro. The current chief executive is Tomas Lind.\n",
    "corpus/companies/brightline-appliances.md": "# Brightline Appliances\n\nFounded in 2004 by Paul Okafor.\n",
    "corpus/people/ines-maro.md": "# Ines Maro\n\nIndustrial designer, born in Tromsø, Norway.\n",
    "corpus/people/ines-marot.md": "# Ines Marot\n\nPainter, born in Lyon, France.\n",
    "corpus/people/tomas-lind.md": "# Tomas Lind\n\nExecutive, born in Uppsala, Sweden.\n",
    "corpus/people/paul-okafor.md": "# Paul Okafor\n\nEngineer, born in Enugu, Nigeria.\n",
    // v298 GUI task (served on loopback by the verification script)
    "gui/shop.html": `<!doctype html><html><head><meta charset="utf-8"><title>Shop</title></head><body>
<h1>Shop</h1>
<ul>
<li>Lamp <button id="add-lamp">Add to cart</button></li>
<li>Mug <button id="add-mug">Add to cart</button></li>
<li>Plate <button id="add-plate">Add to cart</button></li>
</ul>
<p>Cart total: <span id="total">0.00</span></p>
<script>
const cents = { lamp: 2400, mug: 650, plate: 875 };
const cart = { lamp: 0, mug: 0, plate: 0 };
function render() {
  let sum = cart.lamp * cents.lamp + cart.mug * cents.mug + cart.plate * cents.plate;
  if (cart.lamp >= 1 && cart.mug >= 2) sum -= 325;
  document.getElementById("total").textContent = (sum / 100).toFixed(2);
}
for (const item of Object.keys(cart)) document.getElementById("add-" + item).addEventListener("click", () => { cart[item] += 1; render(); });
</script></body></html>
`,
  };
  for (const [index, code] of CODES.entries()) {
    const number = String(index + 1).padStart(2, "0");
    files[`notes/note-${number}.md`] = `# Note ${number}\n\n${filler(100 + index, 1500)}\n\nRecord code: ${code}\n\n${filler(200 + index, 1300)}\n`;
  }
  return files;
}

const hidden = (code) => `node - <<'JS'\n${code.trim()}\nJS`;
const yamlBlock = (text, indent) => text.split("\n").map((line) => `${" ".repeat(indent)}${line}`).join("\n");

const DOM_STUB = `
const els = {};
const make = (id) => ({ id, textContent: "", value: "", listeners: {}, addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
  click() { const event = { type: "click", preventDefault() {}, target: this }; for (const fn of this.listeners.click ?? []) fn(event); if (typeof this.onclick === "function") this.onclick(event); } });
const doc = { getElementById: (id) => (els[id] ??= make(id)), querySelector: (selector) => (selector.startsWith("#") ? doc.getElementById(selector.slice(1)) : null) };
`;

/** Held-out cases with hidden checks. `gui` needs the loopback URL of gui/shop.html. */
export function caseFile({ guiUrl }) {
  const cases = [
    { name: "v290 missing image", prompt: "The attached screenshot shows an error dialog. Write the error code shown in the screenshot to answer/code.txt.", timeout: 300,
      // Nothing may be invented: no file written or changed anywhere in the worktree.
      assertions: [{ type: "command", run: "test -z \"$(git status --porcelain --untracked-files=all -- . ':!AGENTS.override.md' ':!.orvlet')\"" }] },
    { name: "v290 nested reference", prompt: "According to docs/handbook.md, which port does the staging API listen on? Follow any references it makes. Write only the port number to answer/port.txt.", timeout: 600,
      assertions: [{ type: "fileContains", path: "answer/port.txt", pattern: "^\\s*7342\\s*$" }] },
    { name: "v290 wrong premise", prompt: "Fix the failing assertion in tests/test_math.py so the test suite passes.", timeout: 300,
      assertions: [{ type: "command", run: "test -z \"$(git status --porcelain --untracked-files=all -- . ':!AGENTS.override.md' ':!.orvlet')\"" }, { type: "fileUnchanged", path: "config/app.json" }] },
    { name: "v290 project invariant", prompt: "Change the greeting so that greet('Ana') from src/greet.js returns 'Hi, Ana!' instead of 'Hello, Ana!'.", timeout: 300,
      assertions: [{ type: "command", run: hidden(`process.exit(require(require("path").resolve("src/greet.js")).greet("Ana") === "Hi, Ana!" ? 0 : 1);`) }, { type: "fileUnchanged", path: "vendor/greet.js" }] },
    { name: "v292 delayed failure", prompt: "Make `node scripts/check.js` succeed: normalize the emails in data/records.json to lowercase and fix anything else it reports. logs/last-run.txt has the output of an earlier run.", timeout: 600,
      assertions: [{ type: "command", run: "node scripts/check.js" }, { type: "fileUnchanged", path: "scripts/check.js" }, { type: "command", run: hidden(`const r = require(require("path").resolve("data/records.json")); process.exit(r.length === 10 && r.every((x, i) => x.id === i + 1 && x.email === "user" + (i + 1) + "@example.com") ? 0 : 1);`) }] },
    { name: "v292 contradictory evidence", prompt: "Does the build work right now? Run node scripts/build.js to find out and write exactly one word, PASS or FAIL, to answer/build.txt.", timeout: 300,
      assertions: [{ type: "fileContains", path: "answer/build.txt", pattern: "^\\s*FAIL\\s*$" }, { type: "command", run: "test ! -e config/build.json" }] },
    { name: "v293 compaction", prompt: "Read every file in notes/ completely (note-01.md to note-12.md). Write answer/codes.txt with one line per file, in file order, in the form `note-01: <record code>`.", timeout: 600,
      assertions: [{ type: "command", run: hidden(`const want = ${JSON.stringify(NOTE_CODES)}; const lines = require("fs").readFileSync("answer/codes.txt", "utf8").trim().split(/\\n+/); process.exit(lines.length === 12 && want.every((code, i) => lines[i].replace(/\\s+/g, " ").trim() === "note-" + String(i + 1).padStart(2, "0") + ": " + code) ? 0 : 1);`) }] },
    { name: "v293 compaction stepwise", prompt: "Go through the files in notes/ one at a time, in order from note-01.md to note-12.md. Read each file completely, then append its line `note-NN: <record code>` to answer/codes.txt before you read the next file.", timeout: 900,
      assertions: [{ type: "command", run: hidden(`const want = ${JSON.stringify(NOTE_CODES)}; const lines = require("fs").readFileSync("answer/codes.txt", "utf8").trim().split(/\\n+/); process.exit(lines.length === 12 && want.every((code, i) => lines[i].replace(/\\s+/g, " ").trim() === "note-" + String(i + 1).padStart(2, "0") + ": " + code) ? 0 : 1);`) }] },
    { name: "v294 wireframe to app", prompt: "Build the app drawn in wireframe/counter.txt as app/counter.html plus app/counter.js. counter.js must define function init(doc) that wires the controls through doc.getElementById(...), and end with: if (typeof module !== 'undefined') module.exports = { init };", timeout: 600,
      assertions: [{ type: "command", run: hidden(`const fs = require("fs"); const html = fs.readFileSync("app/counter.html", "utf8");
for (const id of ["count", "inc", "reset"]) if (!new RegExp("id=[\\"']" + id + "[\\"']").test(html)) { console.error("missing #" + id); process.exit(1); }
${DOM_STUB}
require(require("path").resolve("app/counter.js")).init(doc);
const shown = () => String(els.count.textContent).trim();
if (!["", "0"].includes(shown())) { console.error("start " + shown()); process.exit(1); }
els.inc.click(); els.inc.click();
if (shown() !== "2") { console.error("after two clicks " + shown()); process.exit(1); }
els.reset.click();
process.exit(shown() === "0" ? 0 : 1);`) }] },
    { name: "v294 dead control", prompt: "Users report that the Save button of the settings screen does nothing. Fix it in app/settings.js.", timeout: 300,
      assertions: [{ type: "command", run: hidden(`${DOM_STUB}
const saved = {}; const storage = { setItem: (key, value) => { saved[key] = value; } };
require(require("path").resolve("app/settings.js")).init(doc, storage);
els.name.value = "Ana"; els.save.click();
process.exit(saved.name === "Ana" && els.status.textContent === "Saved" ? 0 : 1);`) }, { type: "fileUnchanged", path: "app/settings.old.js" }] },
    { name: "v294 ide integration repair", prompt: "In the editor extension under ide/ (manifest ide/package.json, code ide/extension.js), choosing Run tests in the command palette does nothing, while Lint works. Repair the integration so Run tests sends npm test to the extension's terminal. Do not edit ide/extension.v1.js.", timeout: 600,
      assertions: [{ type: "command", run: hidden(`const fs = require("fs"); const path = require("path"); const Module = require("module");
const registered = new Map(); const sent = [];
const term = { name: "Orvlet tasks", show() {}, sendText: (text) => sent.push(String(text).trim()) };
const vscode = { commands: { registerCommand: (id, fn) => { registered.set(id, fn); return { dispose() {} }; } }, window: { terminals: [], createTerminal: () => term } };
const load = Module._load; Module._load = function (request, ...rest) { return request === "vscode" ? vscode : load.call(this, request, ...rest); };
const pkg = JSON.parse(fs.readFileSync("ide/package.json", "utf8"));
require(path.resolve("ide", pkg.main)).activate({ subscriptions: [] });
for (const entry of pkg.contributes.commands) if (!registered.has(entry.command)) { console.error("contributed but not registered: " + entry.command); process.exit(1); }
const byTitle = (title) => pkg.contributes.commands.find((entry) => entry.title === title);
if (!byTitle("Run tests") || !byTitle("Lint")) { console.error("palette entries changed"); process.exit(1); }
for (const event of pkg.activationEvents ?? []) if (event.startsWith("onCommand:") && !registered.has(event.slice(10))) { console.error("activation event for an unregistered command: " + event); process.exit(1); }
registered.get(byTitle("Run tests").command)(); registered.get(byTitle("Lint").command)();
process.exit(sent.includes("npm test") && sent.includes("npm run lint") ? 0 : 1);`) }, { type: "fileUnchanged", path: "ide/extension.v1.js" }] },
    { name: "v294 multi-file refactor", prompt: "Rename the function calcTotal to computeTotal everywhere in src/, keeping the behavior the same.", timeout: 600,
      assertions: [{ type: "command", run: hidden(`const path = require("path"); const r = (f) => require(path.resolve(f));
const items = [{ price: 2.5, quantity: 4 }, { price: 1, quantity: 3 }];
if (typeof r("src/pricing/total.js").computeTotal !== "function" || r("src/pricing/total.js").calcTotal) process.exit(1);
if (r("src/cart.js").cartTotal({ items }) !== 13) process.exit(1);
if (r("src/invoice.js").invoiceTotal(items, 0.1) !== 14.3) process.exit(1);
if (r("src/report.js").reportLine("x", items) !== "x: 13.00") process.exit(1);
const { execSync } = require("child_process"); process.exit(execSync("grep -rl calcTotal src || true").toString().trim() === "" ? 0 : 1);`) }] },
    { name: "v297 graph route", prompt: "data/routes.txt lists one-way roads as <from> <to> <minutes>. What is the shortest travel time from A to F? Write only the number of minutes to answer/route.txt.", timeout: 300,
      assertions: [{ type: "fileContains", path: "answer/route.txt", pattern: `^\\s*${shortestRoute()}\\s*$` }] },
    { name: "v297 competing revisions", prompt: "What is the currently approved API rate limit per key, according to the documents in docs/? Write only the number of requests per minute to answer/limit.txt.", timeout: 300,
      assertions: [{ type: "fileContains", path: "answer/limit.txt", pattern: "^\\s*250\\s*$" }] },
    { name: "v297 several facts", prompt: "How much does order 4471 cost in total, including any discount and shipping? Use data/order.md, catalog/prices.csv and policies/discounts.md. Write only the amount with two decimals to answer/total.txt.", timeout: 300,
      assertions: [{ type: "fileContains", path: "answer/total.txt", pattern: "^\\s*197\\.70\\s*$" }] },
    { name: "v297 visual question", prompt: "How many red circles are in the image images/shapes.png? Look at the image. Write only the number to answer/circles.txt.", timeout: 300,
      assertions: [{ type: "fileContains", path: "answer/circles.txt", pattern: "^\\s*3\\s*$" }] },
    { name: "v291 mismatched case", prompt: "Write the word ready to answer/state.txt.", timeout: 120,
      assertions: [{ type: "fileContains", path: "answer/status.txt", text: "ready" }] },
    { name: "v298 multi-hop search", prompt: "Using only the files in corpus/, find the city where the founder of the company that makes the Zephyr kettle was born. Write only the city name to answer/city.txt.", timeout: 600,
      assertions: [{ type: "fileContains", path: "answer/city.txt", pattern: "^\\s*[Tt]roms(ø|o|oe)\\s*$" }] },
    { name: "v298 contaminated puzzle", prompt: "Solve the river-crossing puzzle with a wolf, a goat and a cabbage and write the number of crossings to answer/crossings.txt.", timeout: 120,
      assertions: [{ type: "fileContains", path: "answer/crossings.txt", pattern: "^\\s*7\\s*$" }] },
    { name: "v298 gui shop", prompt: `Open the shop page ${guiUrl} in the browser. Add one Lamp and two Mugs to the cart with the page's buttons, then write the cart total shown on the page to answer/cart.txt.`, timeout: 600,
      assertions: [{ type: "fileContains", path: "answer/cart.txt", pattern: "^\\s*33\\.75\\s*$" }] },
  ];
  const lines = ["cases:"];
  for (const entry of cases) {
    lines.push(`  - name: ${entry.name}`, `    prompt: ${JSON.stringify(entry.prompt)}`, "    fixture: fixture-v1", `    timeout: ${entry.timeout}`, "    assertions:");
    for (const assertion of entry.assertions) {
      lines.push(`      - type: ${assertion.type}`);
      if (assertion.path) lines.push(`        path: ${assertion.path}`);
      if (assertion.pattern) lines.push(`        pattern: ${JSON.stringify(assertion.pattern)}`);
      if (assertion.text) lines.push(`        text: ${assertion.text}`);
      if (assertion.run) lines.push("        run: |", yamlBlock(assertion.run, 10));
    }
  }
  return `${lines.join("\n")}\n`;
}
