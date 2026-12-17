## Summary

- What does this PR change and why?

## Verification

- [ ] `npm run typecheck` passes
- [ ] `npm run build` passes
- [ ] `npm test` passes (hermetic temp-dir fixtures only — never reads real user home data)
- [ ] `npm run bench -- --assert` passes (100% Recall@1, FTS5 integrity ok, inline MCP responses `< 4.5 KB`)
- [ ] Zero personal paths, chat logs, tokens, or secrets in code, tests, or fixtures
