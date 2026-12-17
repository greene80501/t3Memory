/**
 * Central secret & credential redactor used both on ingest (before persisting to SQLite)
 * and as a defense-in-depth pass on search snippets / read outputs.
 */

interface RedactRule {
  label: string;
  pattern: RegExp;
  replace?: (match: string, ...groups: string[]) => string;
}

const REDACT_RULES: RedactRule[] = [
  // Private key PEM blocks
  {
    label: 'private-key',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  // OpenAI / Anthropic / Stripe / etc. sk- tokens (preserve short code identifiers by requiring length >= 20)
  {
    label: 'api-key',
    pattern: /\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,})\b/g,
  },
  // GitHub tokens (classic, OAuth, user-to-server, fine-grained)
  {
    label: 'github-token',
    pattern: /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,})\b/g,
  },
  // Google API keys
  {
    label: 'google-api-key',
    pattern: /\b(AIza[0-9A-Za-z_-]{30,})\b/g,
  },
  // Slack tokens
  {
    label: 'slack-token',
    pattern: /\b(xox[baprs]-[0-9A-Za-z-]{15,})\b/g,
  },
  // AWS access keys
  {
    label: 'aws-key',
    pattern: /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/g,
  },
  // JWTs (3 base64url segments, header starts with eyJ)
  {
    label: 'jwt',
    pattern: /\b(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
  },
  // Authorization: Bearer <token>
  {
    label: 'bearer-token',
    pattern: /(\bAuthorization\s*:\s*Bearer\s+)([A-Za-z0-9._~+/-]{20,}=*)/gi,
    replace: (_m, prefix) => `${prefix}[REDACTED:bearer-token]`,
  },
  // Explicit env var assignments for secrets (API_KEY=..., SECRET=..., TOKEN=..., PASSWORD=...)
  {
    label: 'env-secret',
    pattern: /(\b[A-Z][A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD|CLIENT_SECRET)\s*=\s*["']?)([^\s"'`;,]{16,})(["']?)/g,
    replace: (_m, prefix, val, suffix) => {
      // Don't redact placeholder examples or already-redacted markers
      if (/^(?:\$\{|your[_-]|example|placeholder|<|\[?REDACTED)/i.test(val)) {
        return `${prefix}${val}${suffix}`;
      }
      return `${prefix}[REDACTED:env-secret]${suffix}`;
    },
  },
];

export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  for (const rule of REDACT_RULES) {
    if (rule.replace) {
      out = out.replace(rule.pattern, rule.replace);
    } else {
      out = out.replace(rule.pattern, `[REDACTED:${rule.label}]`);
    }
  }
  return out;
}

export function containsPotentialSecret(text: string): boolean {
  if (!text) return false;
  return redactSecrets(text) !== text;
}
