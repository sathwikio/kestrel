/** High-confidence secret detection. Used for redaction and privacy tests. */

export interface RedactionResult {
  text: string;
  findings: number;
  kinds: string[];
}

const RULES: Array<{ kind: string; pattern: RegExp; replace: string | ((m: string) => string) }> = [
  { kind: "private_key", pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g, replace: "[REDACTED:private_key]" },
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replace: "[REDACTED:jwt]" },
  { kind: "api_key", pattern: /\b(?:sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, replace: "[REDACTED:api_key]" },
  { kind: "bearer", pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, replace: "Bearer [REDACTED:token]" },
  { kind: "env_assignment", pattern: /\b([A-Z][A-Z0-9_]{2,})\s*=\s*(['"]?)([^\s'"#]{8,})\2/g, replace: (_m) => _m.replace(/=\s*(['"]?).*\1$/, "=[REDACTED:env]") },
  { kind: "email", pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replace: "[REDACTED:email]" },
];

export function redactText(input: string, opts: { email?: boolean } = {}): RedactionResult {
  let text = input;
  const kinds: string[] = [];
  for (const rule of RULES) {
    if (rule.kind === "email" && !opts.email) continue;
    let found = false;
    text = text.replace(rule.pattern, ((match: string, ...args: unknown[]) => {
      found = true;
      if (typeof rule.replace === "function") return rule.replace(match);
      return rule.replace;
    }) as unknown as string);
    if (found && !kinds.includes(rule.kind)) kinds.push(rule.kind);
  }
  return { text, findings: kinds.length, kinds };
}

export function containsSecret(input: string): boolean {
  return redactText(input, { email: true }).findings > 0;
}
