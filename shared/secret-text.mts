// Recognizable secrets in free text, dropped before the text leaves the machine (a Bot archive, a
// catalog entry, or an external memory provider). High-confidence patterns only: this is not a
// guarantee that text has no secrets.
export function redactSecrets(text: string): { text: string; redacted: boolean } {
  const pattern = /-----BEGIN (?:[A-Z ]*PRIVATE KEY)-----[\s\S]*?-----END (?:[A-Z ]*PRIVATE KEY)-----|\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35}|xox[abprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b|\bBearer\s+[A-Za-z0-9._~+\/=-]{20,}/g;
  // A value assigned to a credential-looking name ("password: …", API_KEY=…) is dropped; the name stays.
  const assignment = /\b((?:password|passwd|pwd|api[_-]?key|secret|access[_-]?token|auth[_-]?token|client[_-]?secret)["']?\s*[:=]\s*)(["']?)[^\s"']{6,}\2/gi;
  let redacted = false;
  const cleaned = text.replace(pattern, () => { redacted = true; return "[REDACTED]"; })
    .replace(assignment, (_match, name: string, quote: string) => { redacted = true; return `${name}${quote}[REDACTED]${quote}`; });
  return { text: cleaned, redacted };
}
