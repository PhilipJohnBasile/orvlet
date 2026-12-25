import { useEffect } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $nodesOfType, COMMAND_PRIORITY_CRITICAL, HISTORY_MERGE_TAG, KEY_ENTER_COMMAND, type LexicalEditor } from "lexical";
import { parseCiteChipId } from "@/lib/citeChip.js";
import { PromptMentionNode } from "@/mentions/nodes/PromptMentionNode.js";
import { $createCitationNode } from "@/mentions/nodes/CitationNode.js";

/** Upgrade only cite mentions; all generic token selection and decoration remain unchanged. */
export function registerCitationComments(editor: LexicalEditor): () => void {
  const migrate = (node: PromptMentionNode) => {
    const mention = node.getMention();
    if (mention.category !== "sessions" || !parseCiteChipId(mention.id)) return;
    node.replace($createCitationNode(mention, typeof mention.data?.citationComment === "string" ? mention.data.citationComment : ""));
  };
  const unregister = editor.registerNodeTransform(PromptMentionNode, migrate);
  // setEditorState can restore a legacy snapshot without dirtying its leaf nodes.
  const unregisterRestore = editor.registerUpdateListener(({ editorState }) => {
    const hasLegacyCite = editorState.read(() => $nodesOfType(PromptMentionNode).some((node) => {
      const mention = node.getMention();
      return mention.category === "sessions" && parseCiteChipId(mention.id) !== null;
    }));
    if (hasLegacyCite) editor.update(() => { for (const node of $nodesOfType(PromptMentionNode)) migrate(node); }, { tag: HISTORY_MERGE_TAG });
  });
  const unregisterEnter = editor.registerCommand(KEY_ENTER_COMMAND, (event) =>
    event?.target instanceof Element && event.target.closest("[data-citation-chip]") !== null,
  COMMAND_PRIORITY_CRITICAL);
  editor.update(() => { for (const node of $nodesOfType(PromptMentionNode)) migrate(node); });
  return () => { unregisterRestore(); unregisterEnter(); unregister(); };
}

export function CiteCommentPlugin() {
  const [editor] = useLexicalComposerContext();
  useEffect(() => registerCitationComments(editor), [editor]);
  return null;
}
