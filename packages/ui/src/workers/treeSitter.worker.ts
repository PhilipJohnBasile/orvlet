// The file editor's Tree-sitter worker (specs/file-editor.md, "Syntax highlighting"). A same-origin
// module worker: parses, highlights and folds off the interface thread. Grammar WASMs and queries
// are bundled assets from the grammars' MIT-licensed npm packages; nothing is fetched from elsewhere.
import runtimeWasmUrl from "web-tree-sitter/tree-sitter.wasm?url";
import javascriptWasmUrl from "tree-sitter-javascript/tree-sitter-javascript.wasm?url";
import typescriptWasmUrl from "tree-sitter-typescript/tree-sitter-typescript.wasm?url";
import tsxWasmUrl from "tree-sitter-typescript/tree-sitter-tsx.wasm?url";
import htmlWasmUrl from "tree-sitter-html/tree-sitter-html.wasm?url";
import cssWasmUrl from "tree-sitter-css/tree-sitter-css.wasm?url";
import jsonWasmUrl from "tree-sitter-json/tree-sitter-json.wasm?url";
import pythonWasmUrl from "tree-sitter-python/tree-sitter-python.wasm?url";
import javascriptHighlights from "tree-sitter-javascript/queries/highlights.scm?raw";
import javascriptJsxHighlights from "tree-sitter-javascript/queries/highlights-jsx.scm?raw";
import javascriptParamsHighlights from "tree-sitter-javascript/queries/highlights-params.scm?raw";
import javascriptInjections from "tree-sitter-javascript/queries/injections.scm?raw";
import typescriptHighlights from "tree-sitter-typescript/queries/highlights.scm?raw";
import htmlHighlights from "tree-sitter-html/queries/highlights.scm?raw";
import htmlInjections from "tree-sitter-html/queries/injections.scm?raw";
import cssHighlights from "tree-sitter-css/queries/highlights.scm?raw";
import jsonHighlights from "tree-sitter-json/queries/highlights.scm?raw";
import pythonHighlights from "tree-sitter-python/queries/highlights.scm?raw";
import { TreeSitterEngine } from "../file-editor/codemirror/treeSitterEngine.js";
import { listDocumentSymbols, outlineSyntax, resolveSymbolAt, resolveSymbolByName } from "../file-editor/codemirror/treeSitterSyntaxOutline.js";
import { bundledGrammarSources } from "../file-editor/codemirror/treeSitterGrammarSources.js";
import { parseTreeSitterRequest, type TreeSitterRequest, type TreeSitterResponse } from "../file-editor/codemirror/treeSitterProtocol.js";

async function fetchBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not load a grammar (${response.status}).`);
  return new Uint8Array(await response.arrayBuffer());
}

const sources = bundledGrammarSources(
  {
    javascript: () => fetchBytes(javascriptWasmUrl),
    typescript: () => fetchBytes(typescriptWasmUrl),
    tsx: () => fetchBytes(tsxWasmUrl),
    html: () => fetchBytes(htmlWasmUrl),
    css: () => fetchBytes(cssWasmUrl),
    json: () => fetchBytes(jsonWasmUrl),
    python: () => fetchBytes(pythonWasmUrl),
  },
  {
    javascriptHighlights,
    javascriptJsxHighlights,
    javascriptParamsHighlights,
    javascriptInjections,
    typescriptHighlights,
    htmlHighlights,
    htmlInjections,
    cssHighlights,
    jsonHighlights,
    pythonHighlights,
  },
);

const scope = self as unknown as {
  postMessage(message: TreeSitterResponse, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
};

const enginePromise = TreeSitterEngine.create(sources, new URL(runtimeWasmUrl, self.location.href).href);
// Requests run one after another, so an edit is never applied while a highlight for it is computed.
let queue: Promise<void> = Promise.resolve();

function send(message: TreeSitterResponse): void {
  if (message.type === "highlights") scope.postMessage(message, [message.spans.buffer]);
  else if (message.type === "folds") scope.postMessage(message, [message.ranges.buffer]);
  else scope.postMessage(message);
}

async function sendFolds(engine: TreeSitterEngine, docId: string): Promise<void> {
  const version = engine.version(docId);
  if (version === null) return;
  send({ type: "folds", docId, version, ranges: await engine.folds(docId) });
}

async function handle(request: TreeSitterRequest): Promise<void> {
  const engine = await enginePromise;
  switch (request.type) {
    case "open":
      await engine.open(request.docId, request.languageId, request.text, request.version);
      await sendFolds(engine, request.docId);
      return;
    case "edit": {
      const outcome = await engine.edit(request.docId, request.version, request.baseVersion, request.changes, request.length);
      if (outcome === "resync") send({ type: "resync", docId: request.docId });
      else await sendFolds(engine, request.docId);
      return;
    }
    case "highlight": {
      if (engine.version(request.docId) !== request.version) return;
      const spans = await engine.highlight(request.docId, request.from, request.to);
      send({ type: "highlights", docId: request.docId, version: request.version, from: request.from, to: request.to, spans });
      return;
    }
    case "close":
      engine.close(request.docId);
      return;
    case "analyze": {
      const results = [];
      for (const entry of request.texts) {
        results.push({ id: entry.id, ...(await outlineSyntax(engine, request.languageId, entry.text, entry.ranges)) });
      }
      send({ type: "analysis", docId: request.docId, results });
      return;
    }
    case "declaration": {
      const boundary =
        request.name !== undefined
          ? await resolveSymbolByName(engine, request.languageId, request.text, request.name, request.row)
          : request.row !== undefined
            ? await resolveSymbolAt(engine, request.languageId, request.text, request.row)
            : null;
      send({ type: "declaration", docId: request.docId, boundary });
      return;
    }
    case "symbols": {
      const symbols = await listDocumentSymbols(engine, request.languageId, request.text);
      send({ type: "symbols", docId: request.docId, symbols });
      return;
    }
  }
}

scope.addEventListener("message", (event: MessageEvent) => {
  const request = parseTreeSitterRequest(event.data);
  if (!request) return;
  queue = queue
    .then(() => handle(request))
    .catch((error: unknown) => {
      send({
        type: "failed",
        ...("docId" in request ? { docId: request.docId } : {}),
        message: error instanceof Error ? error.message : String(error),
      });
    });
});

void enginePromise.then(
  () => send({ type: "ready" }),
  (error: unknown) => send({ type: "failed", message: error instanceof Error ? error.message : String(error) }),
);
