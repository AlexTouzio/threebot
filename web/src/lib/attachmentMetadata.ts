import type { Attachment } from "../store/context";

// File bytes and temporary preview URLs belong to the current document.
export function metadata({ type, id, name, mimeType, sizeBytes, environmentId }: Attachment) {
  return { type, id, name, mimeType, sizeBytes, ...(environmentId ? { environmentId } : {}) };
}

function readAttachment(value: unknown): Attachment | null {
  if (!value || typeof value !== "object") return null;
  const { type, id, name, mimeType, sizeBytes, environmentId } = value as Record<string, unknown>;
  if ((type !== "image" && type !== "file") || typeof id !== "string" || !id) return null;
  if (typeof name !== "string" || !name.trim() || typeof mimeType !== "string") return null;
  if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) return null;
  if (environmentId !== undefined && (typeof environmentId !== "string" || !environmentId)) return null;
  return metadata({ type, id, name, mimeType, sizeBytes, environmentId });
}

export function readAttachments(value: unknown): Attachment[] {
  return Array.isArray(value) ? value.flatMap(item => readAttachment(item) ?? []) : [];
}
