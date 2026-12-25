/** A tool's complete output already on disk, and the text shown before and after its view. */
export interface ToolWholeOutputFile {
  path: string;
  /**
   * Byte size of the complete output; the file is used only when it holds all of it. Omitted when
   * the file is final by itself (a finished background task's output file).
   */
  bytes?: number;
  before?: string;
  after?: string;
  /**
   * Set for a new masked Bash output (row 3241): the retained receipt must name this generation
   * before the file is read or hashed. Absent for ordinary tools and historical Bash output.
   */
  safeOutputGeneration?: string;
}
