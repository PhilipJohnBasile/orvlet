// The file editor's TextMate worker (specs/file-editor.md, "Installed TextMate grammars"). A
// same-origin module worker that tokenizes with one installed grammar off the interface thread.
// The grammar is data; nothing in it is evaluated, and nothing is fetched.
import { createTextMateTokenizer, type TextMateTokenizer } from "../file-editor/codemirror/textMateTokenize.js";
import { parseTextMateRequest, type TextMateResponse } from "../file-editor/codemirror/textMateProtocol.js";

let tokenizer: TextMateTokenizer | null = null;

function reply(message: TextMateResponse): void {
  (self as unknown as { postMessage(message: TextMateResponse): void }).postMessage(message);
}

self.addEventListener("message", (event: MessageEvent) => {
  const request = parseTextMateRequest(event.data);
  if (!request) return;
  try {
    if (request.type === "load") {
      tokenizer = createTextMateTokenizer(request.grammar);
      reply({ type: "loaded" });
      return;
    }
    if (!tokenizer) {
      reply({ type: "failed", message: "No grammar is loaded." });
      return;
    }
    reply({ type: "tokens", version: request.version, spans: tokenizer.tokenize(request.text) });
  } catch (error) {
    reply({ type: "failed", message: (error instanceof Error ? error.message : String(error)).slice(0, 500) });
  }
});
