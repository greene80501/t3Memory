# Security Policy

## Supported Versions

Security fixes are applied to the latest `0.x` release on `main`.

## Reporting a Vulnerability

Because **t3Memory** indexes local coding-agent transcripts and provides secret redaction and optional AES-256-GCM vault encryption, we take security issues seriously — especially:

- Secret redaction bypasses (`src/shared/redact.ts`)
- Vault encryption / temp-file handling flaws (`src/shared/vault.ts`)
- Local web UI XSS or unintended network exposure (`src/web/server.ts`)
- SQL injection or command injection in remote sync / LLM CLI helpers (`src/sync/remote.ts`, `src/sync/dream.ts`)

Please **do not** open a public issue with live credentials or exploit payloads. Instead, report privately via [GitHub Security Advisories](https://github.com/greene80501/t3Memory/security/advisories/new). Include steps to reproduce and a minimal sanitized proof of concept.
