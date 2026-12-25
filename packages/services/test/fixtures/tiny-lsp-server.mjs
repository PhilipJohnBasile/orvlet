#!/usr/bin/env node
// A tiny, real stdio language server for the editor pool and editor tests (specs/lsp.md).
// Files of any extension are understood the same way:
// - every occurrence of the word ERROR is an error diagnostic, WARN a warning;
// - completion offers "alpha", "beta" and, after "imp", "importedName";
// - hover over a word says "**word** (tiny)";
// - `def name` declares a symbol; definition, references and rename match whole words in the
//   open documents;
// - code actions on an ERROR diagnostic: "Replace ERROR with OK" (a WorkspaceEdit) and, when the
//   diagnostic says "Cannot find name", "Add import from \"./lib\"" inserting at the top.
// Test hooks: the notification `test/crash` exits with code 3; after `initialized` the server asks
// `workspace/configuration`, `workspace/applyEdit` and `custom/ask` and reports the answers in the
// notification `test/answers`; `test/initializeParams` echoes what `initialize` received.
// Command refactoring: code actions with `only: ["refactor"]` offer "Uppercase the first line",
// whose command `tiny.upper` sends `workspace/applyEdit` and answers the command with the client's
// reply; the notification `test/pushEdit` sends an unsolicited `workspace/applyEdit` and reports
// the reply in `test/pushAnswer`.

const documents = new Map();
let buffer = Buffer.alloc(0);
let nextId = 5000;
const pending = new Map();
const answers = {};

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf("\r\n\r\n");
    if (headerEnd < 0) return;
    const length = Number(/Content-Length: (\d+)/iu.exec(buffer.subarray(0, headerEnd).toString())[1]);
    if (buffer.length < headerEnd + 4 + length) return;
    const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString("utf8");
    buffer = buffer.subarray(headerEnd + 4 + length);
    handle(JSON.parse(body));
  }
});
process.stdin.on("end", () => process.exit(0));

function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function ask(method, params, name) {
  const id = nextId++;
  pending.set(id, name);
  send({ id, method, params });
}

function lineOffsets(text) {
  const offsets = [0];
  for (let index = 0; index < text.length; index += 1) if (text[index] === "\n") offsets.push(index + 1);
  return offsets;
}

function positionAt(text, offset) {
  const offsets = lineOffsets(text);
  let line = 0;
  while (line + 1 < offsets.length && offsets[line + 1] <= offset) line += 1;
  return { line, character: offset - offsets[line] };
}

function offsetAt(text, position) {
  const offsets = lineOffsets(text);
  return (offsets[position.line] ?? text.length) + position.character;
}

function wordAt(text, offset) {
  let start = offset;
  let end = offset;
  while (start > 0 && /\w/u.test(text[start - 1])) start -= 1;
  while (end < text.length && /\w/u.test(text[end])) end += 1;
  return start === end ? null : { start, end, word: text.slice(start, end) };
}

function occurrences(text, word) {
  const found = [];
  const pattern = new RegExp(`\\b${word}\\b`, "gu");
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) found.push(match.index);
  return found;
}

function diagnosticsFor(text) {
  const diagnostics = [];
  for (const [word, severity, message] of [["ERROR", 1, "Cannot find name 'ERROR'."], ["WARN", 2, "Something to check."]]) {
    for (const at of occurrences(text, word)) {
      diagnostics.push({
        range: { start: positionAt(text, at), end: positionAt(text, at + word.length) },
        severity,
        source: "tiny",
        code: severity === 1 ? 2304 : 1,
        message,
      });
    }
  }
  return diagnostics;
}

function publish(uri) {
  const document = documents.get(uri);
  send({
    method: "textDocument/publishDiagnostics",
    params: { uri, version: document.version, diagnostics: diagnosticsFor(document.text) },
  });
}

const commandReplies = new Map();

function handle(message) {
  if (message.method === undefined) {
    const commandId = commandReplies.get(message.id);
    if (commandId !== undefined) {
      commandReplies.delete(message.id);
      send({ id: commandId, result: message.result ?? { error: message.error } });
      return;
    }
    if (message.id === "push") {
      send({ method: "test/pushAnswer", params: message.result ?? { error: message.error } });
      return;
    }
    const name = pending.get(message.id);
    if (name) {
      pending.delete(message.id);
      answers[name] = message.error ? { error: message.error.code } : { result: message.result };
      if (Object.keys(answers).length === 3) send({ method: "test/answers", params: answers });
    }
    return;
  }
  const reply = (result) => send({ id: message.id, result });
  const params = message.params ?? {};
  switch (message.method) {
    case "initialize":
      send({ method: "test/initializeParams", params });
      reply({
        capabilities: {
          textDocumentSync: 1,
          completionProvider: { triggerCharacters: ["."] },
          hoverProvider: true,
          definitionProvider: true,
          referencesProvider: true,
          renameProvider: true,
          codeActionProvider: true,
          documentFormattingProvider: true,
        },
        serverInfo: { name: "tiny", version: "1.0" },
      });
      return;
    case "initialized":
      ask("workspace/configuration", { items: [{ section: "tiny.flag" }] }, "configuration");
      ask("workspace/applyEdit", { edit: { changes: {} } }, "applyEdit");
      ask("custom/ask", {}, "custom");
      return;
    case "shutdown":
      reply(null);
      return;
    case "exit":
      process.exit(0);
      return;
    case "test/crash":
      process.stderr.write("tiny server crashed on purpose\n");
      process.exit(3);
      return;
    case "textDocument/didOpen":
      documents.set(params.textDocument.uri, { text: params.textDocument.text, version: params.textDocument.version });
      publish(params.textDocument.uri);
      return;
    case "textDocument/didChange": {
      const document = documents.get(params.textDocument.uri);
      if (!document) return;
      for (const change of params.contentChanges) {
        if (change.range) {
          const from = offsetAt(document.text, change.range.start);
          const to = offsetAt(document.text, change.range.end);
          document.text = document.text.slice(0, from) + change.text + document.text.slice(to);
        } else {
          document.text = change.text;
        }
      }
      document.version = params.textDocument.version;
      publish(params.textDocument.uri);
      return;
    }
    case "textDocument/didClose":
      documents.delete(params.textDocument.uri);
      return;
    case "textDocument/completion": {
      const document = documents.get(params.textDocument.uri);
      const offset = document ? offsetAt(document.text, params.position) : 0;
      const before = document ? document.text.slice(Math.max(0, offset - 3), offset) : "";
      const items = [{ label: "alpha", kind: 6 }, { label: "beta", kind: 3, detail: "function" }];
      if (before === "imp") items.push({ label: "importedName", kind: 6 });
      reply({ isIncomplete: false, items });
      return;
    }
    case "textDocument/hover": {
      const document = documents.get(params.textDocument.uri);
      const word = document ? wordAt(document.text, offsetAt(document.text, params.position)) : null;
      reply(word ? { contents: { kind: "markdown", value: `**${word.word}** (tiny)` } } : null);
      return;
    }
    case "textDocument/definition": {
      const document = documents.get(params.textDocument.uri);
      const word = document ? wordAt(document.text, offsetAt(document.text, params.position)) : null;
      if (!word) return reply(null);
      for (const [uri, other] of documents) {
        const at = other.text.indexOf(`def ${word.word}`);
        if (at >= 0) {
          const start = positionAt(other.text, at + 4);
          return reply({ uri, range: { start, end: positionAt(other.text, at + 4 + word.word.length) } });
        }
      }
      return reply(null);
    }
    case "textDocument/references":
    case "textDocument/rename": {
      const document = documents.get(params.textDocument.uri);
      const word = document ? wordAt(document.text, offsetAt(document.text, params.position)) : null;
      if (!word) return reply(null);
      const locations = [];
      const changes = {};
      for (const [uri, other] of documents) {
        for (const at of occurrences(other.text, word.word)) {
          const range = { start: positionAt(other.text, at), end: positionAt(other.text, at + word.word.length) };
          locations.push({ uri, range });
          (changes[uri] ??= []).push({ range, newText: params.newName });
        }
      }
      // A second file the editor has not opened, to exercise multi-file planning.
      if (message.method === "textDocument/rename" && params.newName) {
        const other = new URL("other.txt", params.textDocument.uri).href;
        changes[other] = [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: word.word.length } }, newText: params.newName }];
      }
      return reply(message.method === "textDocument/references" ? locations : { changes });
    }
    case "textDocument/codeAction": {
      const uri = params.textDocument.uri;
      const actions = [];
      for (const diagnostic of params.context?.diagnostics ?? []) {
        if (diagnostic.source !== "tiny" || diagnostic.severity !== 1) continue;
        actions.push({
          title: "Replace ERROR with OK",
          kind: "quickfix",
          diagnostics: [diagnostic],
          edit: { changes: { [uri]: [{ range: diagnostic.range, newText: "OK" }] } },
        });
        if (/Cannot find name/u.test(diagnostic.message)) {
          actions.push({
            title: 'Add import from "./lib"',
            kind: "quickfix",
            edit: {
              changes: {
                [uri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: 'import { ERROR } from "./lib";\n' }],
              },
            },
          });
        }
      }
      actions.push({ title: "Organize nothing", kind: "source.organizeImports", command: { title: "noop", command: "tiny.noop" } });
      if ((params.context?.only ?? []).includes("refactor")) {
        actions.push({ title: "Uppercase the first line", kind: "refactor.rewrite", command: { title: "Uppercase", command: "tiny.upper", arguments: [uri] } });
      }
      reply(actions);
      return;
    }
    case "textDocument/formatting": {
      const document = documents.get(params.textDocument.uri);
      if (!document) return reply([]);
      const edits = [];
      const lines = document.text.split("\n");
      lines.forEach((line, index) => {
        const trimmed = line.replace(/\s+$/u, "");
        if (trimmed !== line) {
          edits.push({ range: { start: { line: index, character: trimmed.length }, end: { line: index, character: line.length } }, newText: "" });
        }
      });
      reply(edits);
      return;
    }
    case "workspace/executeCommand": {
      if (params.command === "tiny.upper") {
        const [uri] = params.arguments ?? [];
        const document = documents.get(uri);
        const first = document ? document.text.split("\n")[0] : "";
        const id = nextId++;
        commandReplies.set(id, message.id);
        send({
          id,
          method: "workspace/applyEdit",
          params: { label: "Uppercase", edit: { changes: { [uri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: first.length } }, newText: first.toUpperCase() }] } } },
        });
        return;
      }
      reply(null);
      return;
    }
    case "test/pushEdit":
      send({ id: "push", method: "workspace/applyEdit", params: { edit: { changes: { [params.uri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "PUSHED " }] } } } });
      return;
    default:
      if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: `Unhandled ${message.method}` } });
  }
}

