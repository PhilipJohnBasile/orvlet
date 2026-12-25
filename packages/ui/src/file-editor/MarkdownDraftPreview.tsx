import { MessageResponse } from "@/components/ai-elements/message.js";
import { stripMarkdownFrontmatter } from "@/lib/markdownFrontmatter.js";

export function isMarkdownFileName(fileName: string): boolean {
  return /\.(md|markdown|mdx)$/iu.test(fileName);
}

/** The unsaved draft rendered with the transcript's Markdown renderer; the draft stays the only text owner. */
export function MarkdownDraftPreview({ text, fileName, workspacePath }: { text: string; fileName: string; workspacePath?: string }) {
  return (
    <div
      aria-label={`Preview of ${fileName}`}
      data-testid="file-editor-markdown-preview"
      className="max-h-[45%] min-h-24 overflow-auto border-t border-border bg-background p-4"
    >
      <MessageResponse className="min-w-0 break-words" workspacePath={workspacePath}>
        {stripMarkdownFrontmatter(text)}
      </MessageResponse>
    </div>
  );
}
