import assert from 'node:assert/strict';
import test from 'node:test';
import { isLexicalResultDecisive } from '../dist/lib.mjs';

test('isLexicalResultDecisive skips vectors on clear lexical winners and escalates on narrow/weak hits', () => {
  const clearHit = [
    {
      score: 18.4,
      conversation: { title: 'Proxmox Homelab Tailscale Setup', summary: 'Configured Proxmox node over Tailscale.' },
      snippets: [{ snippet: 'Proxmox Tailscale' }],
    },
    {
      score: 4.2,
      conversation: { title: 'Docker Compose Setup', summary: 'Postgres container.' },
    },
  ];
  assert.equal(isLexicalResultDecisive('proxmox tailscale setup', clearHit), true);

  // Ambiguous margin between #1 and #2 -> escalate to ONNX vectors
  const closeTie = [
    {
      score: 11.2,
      conversation: { title: 'Phone Access Guide', summary: 'Remote control over tunnel.' },
    },
    {
      score: 10.4,
      conversation: { title: 'Laptop Tunnel Setup', summary: 'Remote SSH tunnel.' },
    },
  ];
  assert.equal(isLexicalResultDecisive('control my laptop from my phone', closeTie), false);

  // Low term coverage (paraphrase where query words are absent) -> escalate to ONNX vectors
  const lowCoverage = [
    {
      score: 9.0,
      conversation: { title: 'Mobile Companion App', summary: 'Paired device.' },
    },
  ];
  assert.equal(isLexicalResultDecisive('smartphone remote terminal control', lowCoverage), false);

  // No hits -> escalate
  assert.equal(isLexicalResultDecisive('anything at all', []), false);
});
