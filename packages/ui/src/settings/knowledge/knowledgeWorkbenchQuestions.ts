// Parses the Compare chunking question box (specs/knowledge-preprocessing-workbench.md).
/** One question per line: `question => file-name-or-path[ | marker text]`. */
export function parseWorkbenchQuestions(text: string): { question: string; relevant: { path: string; marker?: string }[] }[] {
  const rows: { question: string; relevant: { path: string; marker?: string }[] }[] = [];
  for (const line of text.split("\n")) {
    const [question, target] = line.split("=>").map((part) => part.trim());
    if (!question || !target) continue;
    const [path, marker] = target.split("|").map((part) => part.trim());
    if (!path) continue;
    rows.push({ question, relevant: [{ path, ...(marker ? { marker } : {}) }] });
  }
  return rows;
}
