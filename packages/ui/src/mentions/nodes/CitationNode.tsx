import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $applyNodeReplacement, $getNodeByKey, DecoratorNode, HISTORY_PUSH_TAG,
  type EditorConfig, type LexicalEditor, type LexicalNode, type NodeKey, type SerializedLexicalNode,
} from "lexical";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { buildCiteMention, citeCommentMarkdown, openCiteChip, parseCiteChipId } from "@/lib/citeChip.js";
import type { PromptMentionPayload } from "@/mentions/nodes/PromptMentionNode.js";

/** Scope is routing context only. Accepted draft content lives exclusively in Lexical. */
export const CitationScopeContext = createContext("");

export function citationEditorScope(input: { workspacePath: string; workspaceIdentity?: string; taskId: string | null; remoteSessionId?: string }): string {
  return JSON.stringify([input.workspaceIdentity?.trim() || input.workspacePath, input.taskId, input.remoteSessionId ?? null]);
}

type SerializedCitationNode = SerializedLexicalNode & {
  type: "prompt-citation";
  version: 1;
  mention: PromptMentionPayload;
  comment: string;
};

export class CitationNode extends DecoratorNode<ReactNode> {
  __mention: PromptMentionPayload;
  __comment: string;
  __plainText = false;

  static getType(): string { return "prompt-citation"; }
  static clone(node: CitationNode): CitationNode {
    return new CitationNode(node.__mention, node.__comment, node.__key);
  }
  afterCloneFrom(previous: this): void {
    super.afterCloneFrom(previous);
    this.__plainText = previous.__plainText;
  }
  constructor(mention: PromptMentionPayload, comment = "", key?: NodeKey) {
    super(key);
    this.__mention = mention;
    this.__comment = comment;
  }
  static importJSON(value: SerializedCitationNode): CitationNode {
    const input = value.mention as PromptMentionPayload | null | undefined;
    const source = typeof input?.id === "string" ? parseCiteChipId(input.id) : null;
    const mention = source
      ? buildCiteMention({ ...source, text: source.excerpt })
      : { id: "", category: "sessions" as const, label: "Saved quotation", value: "", markdown: typeof input?.markdown === "string" ? input.markdown : "" };
    return $createCitationNode(mention, typeof value.comment === "string" ? value.comment : "");
  }
  exportJSON(): SerializedCitationNode {
    return { ...super.exportJSON(), type: "prompt-citation", version: 1, mention: this.getMention(), comment: this.getComment() };
  }
  getMention(): PromptMentionPayload { return this.getLatest().__mention; }
  getComment(): string { return this.getLatest().__comment; }
  getMarkdown(): string { return citeCommentMarkdown(this.getMention().markdown, this.getComment()); }
  getTextContent(): string { return this.getMarkdown(); }
  isPlainText(): boolean { return this.getLatest().__plainText; }
  setPlainText(plain: boolean): this {
    if (this.isPlainText() === plain) return this;
    this.getWritable().__plainText = plain;
    return this;
  }
  setComment(comment: string): this {
    const writable = this.getWritable();
    writable.__comment = comment;
    return writable;
  }
  isInline(): true { return true; }
  createDOM(_config: EditorConfig): HTMLElement {
    const dom = document.createElement("span");
    dom.className = "inline-block align-baseline";
    dom.setAttribute("data-citation-chip", "true");
    return dom;
  }
  updateDOM(): false { return false; }
  decorate(): ReactNode {
    return this.isPlainText() ? this.getMarkdown() : <CitationChip nodeKey={this.getKey()} mention={this.getMention()} comment={this.getComment()} />;
  }
}

export function $createCitationNode(mention: PromptMentionPayload, comment = ""): CitationNode {
  const accepted = typeof comment === "string" ? comment : "";
  // Only the saved quote link is immutable; never append a comment to its label or ID.
  return $applyNodeReplacement(new CitationNode({ ...mention, data: { ...mention.data, citationComment: undefined } }, accepted));
}
export function $isCitationNode(node: LexicalNode | null | undefined): node is CitationNode {
  return node instanceof CitationNode;
}

/** Reject stale events in the same transaction that would accept a comment. */
export function applyCitationComment(editor: LexicalEditor, input: {
  key: NodeKey; comment: string; isCurrent: () => boolean;
}): void {
  editor.update(() => {
    if (!editor.isEditable() || !input.isCurrent()) return;
    const node = $getNodeByKey(input.key);
    if ($isCitationNode(node)) node.setComment(input.comment);
  }, { tag: HISTORY_PUSH_TAG, discrete: true });
}

function CitationChip({ nodeKey, mention, comment }: { nodeKey: NodeKey; mention: PromptMentionPayload; comment: string }) {
  const [editor] = useLexicalComposerContext();
  const scope = useContext(CitationScopeContext);
  const scopeRef = useRef(scope);
  const previousScope = scopeRef.current;
  scopeRef.current = scope;
  const lifetime = useRef(0);
  if (previousScope !== scope) lifetime.current += 1;
  const mounted = useRef(true);
  const [form, setForm] = useState<{ text: string; scope: string; lifetime: number } | null>(null);
  const composing = useRef(false);
  const currentForm = useRef(form);
  currentForm.current = form;
  useEffect(() => {
    mounted.current = true;
    const unregister = editor.registerUpdateListener(({ dirtyElements, dirtyLeaves, editorState, prevEditorState }) => {
      if (editorState === prevEditorState || (!dirtyElements.size && !dirtyLeaves.size)) return;
      lifetime.current += 1;
      currentForm.current = null;
      setForm(null);
    });
    const unregisterEditable = editor.registerEditableListener((editable) => {
      if (editable) return;
      lifetime.current += 1;
      currentForm.current = null;
      setForm(null);
    });
    return () => { mounted.current = false; lifetime.current += 1; unregisterEditable(); unregister(); };
  }, [editor]);
  const visibleForm = form?.scope === scope && form.lifetime === lifetime.current ? form : null;
  const cancel = () => { currentForm.current = null; setForm(null); };
  return (
    <span
      contentEditable={false}
      className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-lg border border-border bg-card px-1.5 py-0.5 text-ui-sm text-foreground"
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) cancel(); }}
      onKeyDown={(event) => {
        // Form keystrokes belong to the native field, including multiline Enter and IME.
        if (visibleForm) {
          event.stopPropagation();
          if (event.key === "Escape" && !event.nativeEvent.isComposing && !composing.current) {
            event.preventDefault(); cancel();
          }
        }
      }}
    >
      <Button type="button" variant="ghost" size="sm" className="h-auto max-w-full whitespace-normal px-1 text-ui-sm" onClick={(event) => { event.stopPropagation(); openCiteChip(mention.id); }}>
        {parseCiteChipId(mention.id) ? mention.label : "Saved quotation"}
      </Button>
      {visibleForm ? (
        <span className="inline-flex w-full flex-col gap-1" data-citation-comment-editor="true">
          <Textarea autoFocus aria-label="Citation comment" data-citation-comment-input="true" value={visibleForm.text}
            onCopyCapture={(event) => event.stopPropagation()}
            onCutCapture={(event) => event.stopPropagation()}
            onPasteCapture={(event) => event.stopPropagation()}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}
            onChange={(event) => setForm({ ...visibleForm, text: event.target.value })} />
          <span className="inline-flex gap-1">
            <Button type="button" size="sm" onClick={(event) => {
              event.stopPropagation();
              if (composing.current) return;
              const captured = visibleForm;
              applyCitationComment(editor, { key: nodeKey, comment: captured.text, isCurrent: () =>
                mounted.current && currentForm.current === captured && scopeRef.current === captured.scope && lifetime.current === captured.lifetime,
              });
              cancel();
            }}>Apply</Button>
            <Button type="button" variant="ghost" size="sm" onClick={(event) => { event.stopPropagation(); cancel(); }}>Cancel</Button>
          </span>
        </span>
      ) : (
        <>
          {comment ? <span className="whitespace-pre-wrap">{comment}</span> : null}
          <Button type="button" variant="ghost" size="sm" disabled={!editor.isEditable()} aria-label="Edit citation comment" onClick={(event) => {
            event.stopPropagation();
            setForm({ text: comment, scope, lifetime: lifetime.current });
          }}>Edit comment</Button>
        </>
      )}
    </span>
  );
}
