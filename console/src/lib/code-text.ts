// Sizing helpers for text shown on screen. Pure, so the code block's fold
// decision can be tested without rendering, and so the panel that decides
// "is this too big to paint inline" is not duplicated per component.

/** Above either of these, text starts collapsed. */
export const FOLD_LINES = 40;
export const FOLD_BYTES = 2048;

/** UTF-8 size of a string: what the service actually sent, not `length`. */
export function byteLength(text: string): number {
  if (typeof TextEncoder === "undefined") return text.length;
  return new TextEncoder().encode(text).length;
}

/** Line count the way an editor counts it: a trailing newline is not a line. */
export function countLines(text: string): number {
  if (text === "") return 0;
  const parts = text.split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts.length;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** True when a blob is big enough that painting it inline is the bug. */
export function isLargeText(text: string): boolean {
  return countLines(text) > FOLD_LINES || byteLength(text) > FOLD_BYTES;
}

/**
 * Pretty-printed JSON for display, or the plain string when the value cannot be
 * serialised (a circular param would otherwise throw inside render).
 */
export function jsonText(value: unknown, indent = 2): string {
  try {
    const text = JSON.stringify(value, null, indent);
    return typeof text === "string" ? text : String(value);
  } catch {
    return String(value);
  }
}
