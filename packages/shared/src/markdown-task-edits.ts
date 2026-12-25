// Apply a GFM parser's list-item source position without searching other lines.
export function taskListMarkerOffset(source: string, start: number): number | null {
  if (!Number.isSafeInteger(start) || start < 0) return null;
  const marker = /[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+\[([ xX])\](?=[ \t\r\n]|$)/uy;
  marker.lastIndex = start;
  return marker.test(source) ? marker.lastIndex - 3 : null;
}

export function setMarkdownTaskChecked(source: string, offset: number, checked: boolean): string {
  if (!Number.isSafeInteger(offset) || offset < 0 || !/^\[[ xX]\]$/u.test(source.slice(offset, offset + 3))) return source;
  return source.slice(0, offset + 1) + (checked ? "x" : " ") + source.slice(offset + 2);
}
