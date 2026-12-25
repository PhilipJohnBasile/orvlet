# MCP image results reach the model as images (row 2576)

Behavior:
- An MCP tool result `image` block (base64 `data` + `mimeType`) becomes an `image` content block in the tool-result message (`formatContentBlock`, `apps/orvlet-cli/packages/core/src/mcp/index.ts`). An image block without data or mimeType becomes a text note.
- Provider encoding (`apps/orvlet-cli/packages/adapters/src/model/transform.ts`, `tool-result-media-projection.ts`): Anthropic and Responses-style providers send the image inside the tool result (`image-data`); chat-completions-style providers (`openai-compatible`, `gateway`, or apiFormat `openai-chat-completions`) send a text tool message plus a following user message with an `image` part.
- A model whose input format does not support images receives a text note ("... not supported") instead of an image part.
- The request inspector (last model request) shows the image part with its media type; the base64 payload is replaced by `[image omitted from model-io: <type>, <n> chars]` (`runner-debug-redaction.ts`).
- The MCP transcript card (`packages/ui/src/ToolCallBlocks/renderers/mcp.tsx`, `mcpResultModel.ts`) extracts up to 8 safe raster image blocks (`image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif` — never SVG or HTML) returned by the MCP tool and renders clickable inline thumbnails that open Orvlet's `ImagePreviewDialog` gallery.

Proof: `apps/orvlet-cli/packages/core/test/mcp-image-result-row2576.test.ts` and `packages/ui/test/chatGeneratedOutputsParity.test.tsx`.
