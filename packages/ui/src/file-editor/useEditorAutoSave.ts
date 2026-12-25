import { useEffect, useRef } from "react";
import { isDraftDirty, useFileEditorDraftStore } from "@/lib/fileEditor.js";
import { AUTO_SAVE_DELAY_MS, autoSaveAttemptKey, shouldAutoSave } from "./editorSaveMode.js";

/**
 * Auto save (row 1913): writes the dirty draft once the user stops typing. It reuses the editor's
 * own `save`, so the content-hash precondition still applies and a file that changed on disk opens
 * the conflict prompt instead of being overwritten. A draft text that was already tried on the
 * same disk version (a failed or conflicting save) is not tried again until it changes.
 */
export function useEditorAutoSave(input: {
  draftKey: string;
  autoSave: boolean;
  loading: boolean;
  saving: boolean;
  conflict: boolean;
  held: boolean;
  save: () => Promise<boolean>;
}): void {
  const { draftKey, autoSave, loading, saving, conflict, held, save } = input;
  const draft = useFileEditorDraftStore((state) => state.drafts[draftKey]);
  const attempted = useRef<string | null>(null);
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    if (!draft) return;
    const dirty = isDraftDirty(draft);
    if (!dirty) {
      attempted.current = null;
      return;
    }
    if (!shouldAutoSave({ autoSave, dirty, loading, saving, conflict, held })) return;
    const key = `${draftKey}\u0000${autoSaveAttemptKey(draft)}`;
    if (attempted.current === key) return;
    const timer = setTimeout(() => {
      attempted.current = key;
      void saveRef.current();
    }, AUTO_SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [draftKey, draft, autoSave, loading, saving, conflict, held]);
}
