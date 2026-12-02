/** Collapses whitespace to single spaces (for one-line titles). */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
