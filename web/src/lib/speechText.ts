const MAX_SPEECH_CHARS = 8_000;

/**
 * Turn a Bot's Markdown reply into clean spoken prose: strips syntax, tables, HTML comments/tags,
 * links, and code blocks while preserving readable wording and identifiers like `snake_case`.
 */
export function stripMarkdownForSpeech(markdown: string): string {
  if (!markdown) return "";
  return markdown
    // Normalize line endings.
    .replace(/\r\n?/g, "\n")
    // Strip HTML comments (including owner-lock markers) and raw HTML tags.
    .replace(/<!--[\s\S]*?-->/g, " ")
    // Replace fenced code blocks (backticks or tildes) with a short spoken cue.
    .replace(/(^|\n)[ \t]*(?:```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*(?:```|~~~)[ \t]*(?=\n|$)|$)/g, "$1 Code block. ")
    // Unwrap inline code spans cleanly.
    .replace(/`([^`\n]+)`/g, "$1")
    // Drop Markdown images completely.
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    // Keep Markdown link text, discard URL target.
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    // Strip remaining HTML tags.
    .replace(/<\/?[a-z][a-z0-9-]*(?:\s+[^>]*)?>/gi, " ")
    // Replace bare URLs with a brief cue.
    .replace(/https?:\/\/\S+/gi, " link ")
    // Remove horizontal rules and table separator lines.
    .replace(/^\s*(?:[-*_]\s*){3,}$/gm, " ")
    .replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/gm, " ")
    // Strip headings, blockquotes, task checkboxes, and list markers.
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/gm, "")
    // Remove bold / strikethrough / italic markers without eating underscores inside identifiers.
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/~~([^~\n]+)~~/g, "$1")
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/g, "$1$2")
    .replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, "$1$2")
    // Turn Markdown table column separators into brief spoken pauses.
    .replace(/\|/g, ", ")
    // Collapse repeated punctuation / whitespace.
    .replace(/\s+([,.;!?])/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SPEECH_CHARS);
}
