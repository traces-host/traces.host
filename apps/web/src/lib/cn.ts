/** Joins class names, skipping falsy values (no tailwind-merge: variants never conflict here). */
export function cn(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}
