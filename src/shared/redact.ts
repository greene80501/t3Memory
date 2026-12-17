/**
 * Central secret & credential redactor used both on ingest (before persisting to SQLite)
 * and as a defense-in-depth pass on search snippets / read outputs.
 * Bump REDACTOR_VERSION whenever new patterns are added so existing DBs auto-rescrub once.
 */
export const REDACTOR_VERSION = 2;

interface RedactRule {
  label: string;
  pattern: RegExp;
  replace?: (match: string, ...groups: string[]) => string;
}

const PLACEHOLDER_RE =
  /^(?:\$\{|%[^%]+%|your[_-]|my[_-]|example|sample|dummy|fake|placeholder|changeme|change[_-]?me|replace[_-]?me|insert[_-]|xxx+|test(?:ing)?|none|null|true|false|<[^>]*>|\[?REDACTED|\d+$)/i;

const REDACT_RULES: RedactRule[] = [
  // Private key PEM / OpenSSH / PGP blocks
  {
    label: 'private-key',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
  },
  // PuTTY private key body
  {
    label: 'putty-private-key',
    pattern: /(Private-Lines:\s*\d+\r?\n)([A-Za-z0-9+/=\r\n]{20,})/g,
    replace: (_m, header) => `${header}[REDACTED:putty-private-key]\n`,
  },
  // OpenAI / Anthropic / Stripe / etc. sk- tokens (preserve short code identifiers by requiring length >= 20)
  {
    label: 'api-key',
    pattern: /\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,})\b/g,
  },
  // Stripe webhook secrets
  {
    label: 'webhook-secret',
    pattern: /\b(whsec_[A-Za-z0-9]{20,})\b/g,
  },
  // GitHub tokens (classic, OAuth, user-to-server, fine-grained)
  {
    label: 'github-token',
    pattern: /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,})\b/g,
  },
  // GitLab personal access tokens
  {
    label: 'gitlab-token',
    pattern: /\b(glpat-[A-Za-z0-9_-]{20,})\b/g,
  },
  // npm / PyPI / HuggingFace / Tailscale / SendGrid tokens
  {
    label: 'package-token',
    pattern: /\b(npm_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{30,}|hf_[A-Za-z0-9]{25,})\b/g,
  },
  {
    label: 'tailscale-key',
    pattern: /\b(tskey-(?:auth|api|client)-[A-Za-z0-9_-]{15,})\b/g,
  },
  {
    label: 'sendgrid-key',
    pattern: /\b(SG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})\b/g,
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
  // Authorization: Bearer / Basic <token>
  {
    label: 'bearer-token',
    pattern: /(\bAuthorization\s*:\s*(?:Bearer|Basic)\s+)([A-Za-z0-9._~+/-]{12,}=*)/gi,
    replace: (_m, prefix, val) =>
      PLACEHOLDER_RE.test(val) ? `${prefix}${val}` : `${prefix}[REDACTED:bearer-token]`,
  },
  // HTTP Cookie and Set-Cookie headers (scrub cookie values while keeping directives like Path/HttpOnly)
  {
    label: 'cookie',
    pattern: /^((?:Set-)?Cookie\s*:\s*)(.+)$/gim,
    replace: (_m, prefix, rest) => {
      const cleaned = rest.replace(/([A-Za-z0-9_.-]+)=([^;\r\n]+)/g, (pair: string, name: string, val: string) => {
        if (/^(?:path|domain|expires|max-age|samesite|priority|partitioned)$/i.test(name)) return pair;
        if (PLACEHOLDER_RE.test(val.trim())) return pair;
        return `${name}=[REDACTED:cookie]`;
      });
      return `${prefix}${cleaned}`;
    },
  },
  // Database & service connection strings with embedded passwords (postgres://user:pass@host, redis://:pass@host, etc.)
  {
    label: 'connection-password',
    pattern:
      /(\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver|clickhouse|https?):\/\/[^/\s:@]*:)([^\s/@"'`<>]+)(@[^\s"'`<>]+)/gi,
    replace: (_m, prefix, pass, suffix) => {
      if (PLACEHOLDER_RE.test(pass) || pass.toLowerCase() === 'password' || pass.toLowerCase() === 'pass') {
        return `${prefix}${pass}${suffix}`;
      }
      return `${prefix}[REDACTED:connection-password]${suffix}`;
    },
  },
  // sshpass -p <password> (inline or quoted)
  {
    label: 'ssh-password',
    pattern: /(\bsshpass\s+-p\s*)(["']?)([^\s"']+)\2/gi,
    replace: (_m, prefix, quote, val) => {
      if (PLACEHOLDER_RE.test(val)) return `${prefix}${quote}${val}${quote}`;
      return `${prefix}${quote}[REDACTED:ssh-password]${quote}`;
    },
  },
  // Explicit .env / shell secret assignments (exact sensitive name or *_SUFFIX before `=`)
  {
    label: 'env-secret',
    pattern:
      /(\b(?:export\s+)?(?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|REFRESH_TOKEN|BEARER_TOKEN|API_TOKEN|GITHUB_TOKEN|NPM_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|DB_PASS|PASSPHRASE|CLIENT_SECRET|JWT_SECRET|SESSION_SECRET|WEBHOOK_SECRET|SIGNING_KEY|ENCRYPTION_KEY|SERVICE_ROLE_KEY|SSHPASS)\s*=\s*["']?)([^\s"'`;,]{8,})(["']?)/g,
    replace: (_m, prefix, val, suffix) => {
      if (PLACEHOLDER_RE.test(val)) {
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
