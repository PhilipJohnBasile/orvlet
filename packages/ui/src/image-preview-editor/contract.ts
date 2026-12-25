export interface ImageComposerTarget {
  /**
   * Adds an exported image file to the active composer draft; returns false if rejected. When
   * `editedSrc` is the preview URL of an image already in that draft, the export replaces it, so an
   * unredacted original is never sent next to its redacted copy.
   */
  append(file: File, editedSrc?: string): boolean;
}

export type ImagePreviewNavigationGuard = (proceed: () => void) => void;

export interface ImagePreviewEditorSurfaceProps {
  src: string;
  alt: string;
  filename?: string;
  imageTestId?: string;
  /** Invoked after the annotated PNG is successfully exported and appended to the active composer. */
  onSaved: () => void;
  /** Invoked when the user dismisses the editor surface or finishes exiting. */
  onExit: () => void;
  /** Registers a guard consulted before closing the dialog or switching gallery items. */
  onNavigationGuardChange?: (guard: ImagePreviewNavigationGuard | null) => void;
}
