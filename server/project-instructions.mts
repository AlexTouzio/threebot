import { splitManaged } from "./bot-template.mts";

export const CODEX_PROJECT_DOC_MAX_BYTES = 32 * 1024;
export type CodexInstructionFile = "AGENTS.md" | "AGENTS.override.md";

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");
const shortened = "(Snapshot shortened; read the memory files for the rest.)";
const memoryEnd = `${shortened}\n</memory>`;

/** Keep the whole document except for the generated snapshot, whose tail holds Bot memory, then shared memory. */
export function budgetProjectInstructions(content: string, limit = CODEX_PROJECT_DOC_MAX_BYTES): string {
  const bytes = byteLength(content);
  if (bytes <= limit) return content;
  const parts = splitManaged(content);
  if (!parts) return content;
  const snapshot = /^<memory>\r?\n### Shared by all Bots\r?\n[\s\S]*?^<\/memory>\r?$/mu.exec(parts.managed);
  if (!snapshot) return content;

  const from = parts.prefix.length + snapshot.index;
  const to = from + snapshot[0].length;
  const available = limit - (bytes - byteLength(snapshot[0]));
  const lines = snapshot[0].split(/\r?\n/u).slice(0, -1);
  const kept: string[] = [];
  let remaining = available - byteLength(memoryEnd);
  for (const line of lines) {
    const size = byteLength(line) + 1;
    if (line === shortened || size > remaining) break;
    kept.push(line);
    remaining -= size;
  }
  while (kept.at(-1) === "" || kept.at(-1)?.startsWith("### ")) kept.pop();
  const replacement = kept.length > 1 ? [...kept, memoryEnd].join("\n") : "";
  return content.slice(0, from) + replacement + content.slice(to);
}

export function projectInstructionWarning(file: CodexInstructionFile, bytes: number) {
  return bytes > CODEX_PROJECT_DOC_MAX_BYTES ? { file, bytes, limitBytes: CODEX_PROJECT_DOC_MAX_BYTES } : null;
}

export function warnProjectInstructions(slug: string, file: CodexInstructionFile, bytes: number) {
  const warning = projectInstructionWarning(file, bytes);
  if (warning) console.warn(`[instructions] ${slug}/${file}: ${bytes} bytes; Codex may truncate at its default ${warning.limitBytes}-byte project instruction limit.`);
}
