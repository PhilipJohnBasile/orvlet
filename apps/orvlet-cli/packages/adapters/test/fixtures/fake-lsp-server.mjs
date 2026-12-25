#!/usr/bin/env node
// A tiny stdio language server for tests. It understands ".fake" files:
// - a line containing ERROR or WARN produces an error or warning diagnostic;
// - `function name` declares a symbol; definition/references/rename match whole words across
//   every *.fake file in the workspace root.
// Environment: FAKE_LSP_MODE = normal | crash-on-hover | fail-initialize; FAKE_LSP_STATE = a file
// that records one line per start ("start <pid>").

import { appendFileSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const mode = process.env.FAKE_LSP_MODE ?? "normal";
if (process.env.FAKE_LSP_STATE) appendFileSync(process.env.FAKE_LSP_STATE, `start ${process.pid}\n`);

let rootPath = process.cwd();
let configuration = null;
const documents = new Map();
let buffer = Buffer.alloc(0);
let nextServerRequestId = 1000;

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf("\r\n\r\n");
    if (headerEnd < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, headerEnd).toString())[1]);
    if (buffer.length < headerEnd + 4 + length) return;
    const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString("utf8");
    buffer = buffer.subarray(headerEnd + 4 + length);
    handle(JSON.parse(body));
  }
});

function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function handle(message) {
  if (message.method === undefined) {
    if (message.id === 1000) configuration = message.result;
    return;
  }
  const reply = (result) => send({ id: message.id, result });
  const params = message.params ?? {};
  switch (message.method) {
    case "initialize":
      if (mode === "fail-initialize") {
        process.stderr.write("fake server refuses to initialize\n");
        process.exit(2);
      }
      // Like sourcekit-lsp, answer with canonical paths (symlinks resolved).
      rootPath = realpathSync(fileURLToPath(params.rootUri));
      reply({
        capabilities: {
          textDocumentSync: 1,
          definitionProvider: true,
          referencesProvider: true,
          hoverProvider: true,
          documentSymbolProvider: true,
          workspaceSymbolProvider: true,
          renameProvider: true,
          codeActionProvider: { resolveProvider: true },
        },
      });
      return;
    case "initialized":
      send({ id: nextServerRequestId++, method: "workspace/configuration", params: { items: [{ section: "fake" }] } });
      return;
    case "shutdown":
      reply(null);
      return;
    case "exit":
      process.exit(0);
      return;
    case "textDocument/didOpen":
      documents.set(params.textDocument.uri, { text: params.textDocument.text, version: params.textDocument.version });
      publish(params.textDocument.uri);
      return;
    case "textDocument/didChange":
      documents.set(params.textDocument.uri, {
        text: params.contentChanges[0].text,
        version: params.textDocument.version,
      });
      publish(params.textDocument.uri);
      return;
    case "textDocument/didClose":
      documents.delete(params.textDocument.uri);
      return;
    case "textDocument/hover": {
      const word = wordAt(params);
      if (word === "slow") return;
      if (mode === "crash-on-hover") {
        process.stderr.write("fake server crashed on hover\n");
        process.exit(3);
      }
      const value = word === "config" ? JSON.stringify(configuration) : `**${word}**: fake hover`;
      reply({ contents: { kind: "markdown", value } });
      return;
    }
    case "textDocument/definition": {
      const word = wordAt(params);
      const found = occurrences(word).find((entry) => entry.lineText.includes(`function ${word}`));
      reply(found ? { uri: found.uri, range: found.range } : null);
      return;
    }
    case "textDocument/references":
      reply(occurrences(wordAt(params)).map(({ uri, range }) => ({ uri, range })));
      return;
    case "textDocument/documentSymbol":
      reply(symbolsIn(params.textDocument.uri));
      return;
    case "workspace/symbol":
      reply(
        workspaceFiles().flatMap((uri) =>
          symbolsIn(uri)
            .filter((symbol) => symbol.name.includes(params.query))
            .map((symbol) => ({ name: symbol.name, kind: symbol.kind, location: { uri, range: symbol.range } })),
        ),
      );
      return;
    case "textDocument/codeAction": {
      // A fix per ERROR diagnostic in the context (edit given), and a resolvable action (data only).
      const actions = [];
      for (const diagnostic of params.context?.diagnostics ?? []) {
        if (diagnostic.code !== "F001") continue;
        actions.push({
          title: "Replace ERROR with OK",
          kind: "quickfix",
          isPreferred: true,
          diagnostics: [diagnostic],
          edit: { changes: { [params.textDocument.uri]: [{ range: diagnostic.range, newText: "OK" }] } },
        });
      }
      if (!params.context?.only || params.context.only.includes("refactor")) {
        actions.push({ title: "Uppercase the line", kind: "refactor.rewrite", data: { uri: params.textDocument.uri, line: params.range.start.line } });
      }
      actions.push({ title: "Run a server command", kind: "source", command: { title: "noop", command: "fake.noop" } });
      reply(actions);
      return;
    }
    case "codeAction/resolve": {
      const { uri, line } = params.data;
      const lineText = textOf(uri).split("\n")[line] ?? "";
      reply({
        ...params,
        edit: { changes: { [uri]: [{ range: { start: { line, character: 0 }, end: { line, character: lineText.length } }, newText: lineText.toUpperCase() }] } },
      });
      return;
    }
    case "textDocument/rename": {
      const changes = {};
      for (const { uri, range } of occurrences(wordAt(params))) {
        (changes[uri] ??= []).push({ range, newText: params.newName });
      }
      reply({ changes });
      return;
    }
    default:
      if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: "not found" } });
  }
}

function publish(uri) {
  const document = documents.get(uri);
  const diagnostics = [];
  document.text.split("\n").forEach((line, index) => {
    for (const [marker, severity] of [["ERROR", 1], ["WARN", 2]]) {
      const column = line.indexOf(marker);
      if (column >= 0) {
        diagnostics.push({
          range: { start: { line: index, character: column }, end: { line: index, character: column + marker.length } },
          severity,
          source: "fake",
          code: marker === "ERROR" ? "F001" : "F002",
          message: `${marker.toLowerCase()} marker found`,
        });
      }
    }
  });
  setTimeout(() => send({ method: "textDocument/publishDiagnostics", params: { uri, version: document.version, diagnostics } }), 20);
}

function textOf(uri) {
  return documents.get(uri)?.text ?? readFileSync(fileURLToPath(uri), "utf8");
}

function workspaceFiles() {
  return readdirSync(rootPath)
    .filter((name) => name.endsWith(".fake"))
    .sort()
    .map((name) => pathToFileURL(join(rootPath, name)).href);
}

function wordAt(params) {
  const line = textOf(params.textDocument.uri).split("\n")[params.position.line] ?? "";
  let start = params.position.character;
  let end = start;
  while (start > 0 && /\w/.test(line[start - 1])) start -= 1;
  while (end < line.length && /\w/.test(line[end])) end += 1;
  return line.slice(start, end);
}

function occurrences(word) {
  if (!word) return [];
  const found = [];
  for (const uri of workspaceFiles()) {
    textOf(uri)
      .split("\n")
      .forEach((lineText, line) => {
        for (const match of lineText.matchAll(new RegExp(`\\b${word}\\b`, "g"))) {
          found.push({
            uri,
            lineText,
            range: { start: { line, character: match.index }, end: { line, character: match.index + word.length } },
          });
        }
      });
  }
  return found;
}

function symbolsIn(uri) {
  const symbols = [];
  textOf(uri)
    .split("\n")
    .forEach((lineText, line) => {
      const match = /function (\w+)/.exec(lineText);
      if (!match) return;
      const character = match.index + "function ".length;
      const range = { start: { line, character }, end: { line, character: character + match[1].length } };
      symbols.push({ name: match[1], kind: 12, range, selectionRange: range, children: [] });
    });
  return symbols;
}
