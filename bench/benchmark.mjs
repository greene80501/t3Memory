import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { T3MemoryDatabase, T3MemoryEngine } from '../dist/lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', 'dist', 'bin.mjs');

function estTokens(text) {
  return Math.ceil((text || '').length / 4);
}

/**
 * Self-contained synthetic benchmark corpus (zero personal data):
 * Includes multi-agent threads (codex, claude-code, t3code, opencode) plus a 500-message
 * mega-thread to stress-test length normalization, typo recall, synonyms, and MCP payload budgets.
 */
function buildSyntheticCorpus(now) {
  const megaMsgs = [];
  for (let i = 0; i < 500; i++) {
    megaMsgs.push({
      ordinal: i,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content:
        i === 42
          ? 'Checking remote phone connectivity while debugging unrelated socket loop.'
          : i === 240
            ? 'Control daemon restarts and chrome links inside browser test harness.'
            : `Native C backend server rewrite step ${i}: memory arena allocator, epoll loop, and JSON frame parser.`,
      createdAt: now - 86_400_000 * 2 + i * 1000,
    });
  }

  const longLandingMsgs = [];
  for (let i = 0; i < 120; i++) {
    longLandingMsgs.push({
      ordinal: i,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content:
        i === 64
          ? 'Updated NovaGate hero interactive canvas and Tailwind CSS grid layout in HeroCanvas.tsx.'
          : `Landing page redesign iteration ${i} refining typography, contrast, and spacing.`,
      createdAt: now - 86_400_000 * 3 + i * 2000,
    });
  }

  return [
    {
      id: 'claude-code:mega-rewrite-001',
      source: 'claude-code',
      externalId: 'mega-rewrite-001',
      hostId: 'local',
      title: 'Native C Backend Rewrite Mega Session',
      summary: 'Outcome: Compiled standalone C event loop and arena allocator.',
      workspace: 'C:/Repos/core-server',
      gitBranch: 'main',
      model: 'claude-opus',
      filesTouched: ['src/server.c', 'src/arena.h'],
      tags: ['claude-code'],
      hasBody: true,
      isSubagent: false,
      createdAt: now - 86_400_000 * 2,
      updatedAt: now - 86_400_000,
      sourcePath: '/synthetic/mega.jsonl',
      sourceMtimeMs: now,
      messages: megaMsgs,
    },
    {
      id: 'codex:a1b2c3d4-0001',
      source: 'codex',
      externalId: 'a1b2c3d4-0001',
      hostId: 'local',
      title: 'I need to redisgn acmelabs.dev landing page',
      summary: 'Outcome: Deployed redesigned hero and NovaGate interactive visualization. | Files: HeroCanvas.tsx',
      workspace: 'C:/Repos/acmelabs-web',
      gitBranch: 'redesign',
      model: 'gpt-5',
      filesTouched: ['src/HeroCanvas.tsx', 'src/Compare.html'],
      tags: ['codex'],
      hasBody: true,
      isSubagent: false,
      createdAt: now - 86_400_000 * 3,
      updatedAt: now - 86_400_000 * 2,
      sourcePath: '/synthetic/codex1.sqlite',
      sourceMtimeMs: now,
      messages: longLandingMsgs,
    },
    {
      id: 'codex:b2c3d4e5-0002',
      source: 'codex',
      externalId: 'b2c3d4e5-0002',
      hostId: 'local',
      title: 'Open links in Chrome instead of built-in brosewr',
      summary: 'Outcome: Switched open-link-in-target-preference to external-browser for Chrome.',
      workspace: 'C:/Repos/dotfiles',
      gitBranch: null,
      model: 'gpt-5',
      filesTouched: ['config.toml'],
      tags: ['codex'],
      hasBody: true,
      isSubagent: false,
      createdAt: now - 86_400_000 * 4,
      updatedAt: now - 86_400_000 * 4,
      sourcePath: '/synthetic/codex2.sqlite',
      sourceMtimeMs: now,
      messages: [
        { ordinal: 0, role: 'user', content: 'When codex gives me a link it opens in the codex brosewr, make it open in chrome', createdAt: now - 86_400_000 * 4 },
        { ordinal: 1, role: 'assistant', content: 'Updated config.toml so web and localhost links open in Google Chrome.', createdAt: now - 86_400_000 * 4 + 1000 },
      ],
    },
    {
      id: 't3code:c3d4e5f6-0003',
      source: 't3code',
      externalId: 'c3d4e5f6-0003',
      hostId: 'local',
      title: 'Remote T3 Code Access From Phone',
      summary: 'Outcome: Paired mobile access via Tailscale tunnel.',
      workspace: 'C:/Repos/infra',
      gitBranch: null,
      model: 'gemini',
      filesTouched: [],
      tags: ['t3code'],
      hasBody: true,
      isSubagent: false,
      createdAt: now - 3_600_000 * 5,
      updatedAt: now - 3_600_000 * 4,
      sourcePath: '/synthetic/statev2.sqlite',
      sourceMtimeMs: now,
      messages: [
        { ordinal: 0, role: 'user', content: 'I want to maange this laptop T3 Code from my phone', createdAt: now - 3_600_000 * 5 },
        { ordinal: 1, role: 'assistant', content: 'Run t3 up --connect and scan the QR pairing code on your phone.', createdAt: now - 3_600_000 * 4 },
      ],
    },
    {
      id: 't3code:d4e5f6a7-0004',
      source: 't3code',
      externalId: 'd4e5f6a7-0004',
      hostId: 'local',
      title: 'Agent Chrome Browser Control Tool',
      summary: 'Outcome: Built MV3 extension + local daemon with tab groups and snapshot locators. | Files: manifest.json, background.ts',
      workspace: 'C:/Repos/browser-bridge',
      gitBranch: 'main',
      model: 'gemini',
      filesTouched: ['src/extension/manifest.json', 'src/extension/background.ts'],
      tags: ['t3code'],
      hasBody: true,
      isSubagent: false,
      createdAt: now - 3_600_000 * 3,
      updatedAt: now - 3_600_000,
      sourcePath: '/synthetic/statev2.sqlite',
      sourceMtimeMs: now,
      messages: [
        { ordinal: 0, role: 'user', content: 'Build a Chrome browser control extension so coding agents can attach to my active tabs', createdAt: now - 3_600_000 * 3 },
        { ordinal: 1, role: 'assistant', content: 'Built MV3 Chrome extension with tab groups, DOM snapshots, and MCP stdio server.', createdAt: now - 3_600_000 },
      ],
    },
    {
      id: 'claude-code:e5f6a7b8-0005',
      source: 'claude-code',
      externalId: 'e5f6a7b8-0005',
      hostId: 'local',
      title: 'Transfer Claude Code session to another PC',
      summary: 'Outcome: Exported ~/.claude/projects JSONL and resumed on secondary workstation.',
      workspace: 'C:/Repos/notes',
      gitBranch: null,
      model: 'claude-opus',
      filesTouched: [],
      tags: ['claude-code'],
      hasBody: true,
      isSubagent: false,
      createdAt: now - 86_400_000 * 6,
      updatedAt: now - 86_400_000 * 6,
      sourcePath: '/synthetic/claude5.jsonl',
      sourceMtimeMs: now,
      messages: [
        { ordinal: 0, role: 'user', content: 'How do I transfer my Claude Code session to another PC?', createdAt: now - 86_400_000 * 6 },
        { ordinal: 1, role: 'assistant', content: 'Copy the session JSONL under ~/.claude/projects to the target workstation and run claude --resume.', createdAt: now - 86_400_000 * 6 + 1000 },
      ],
    },
    {
      id: 'claude-code:f6a7b8c9-0006',
      source: 'claude-code',
      externalId: 'f6a7b8c9-0006',
      hostId: 'local',
      title: '404 indexing errors on acmelabs.dev',
      summary: 'Outcome: Fixed canonical URLs, sitemap.xml, and benchmark page SEO titles.',
      workspace: 'C:/Repos/acmelabs-web',
      gitBranch: 'seo',
      model: 'claude-opus',
      filesTouched: ['public/sitemap.xml', 'src/pages/benchmarks.tsx'],
      tags: ['claude-code'],
      hasBody: true,
      isSubagent: false,
      createdAt: now - 86_400_000 * 5,
      updatedAt: now - 86_400_000 * 5,
      sourcePath: '/synthetic/claude6.jsonl',
      sourceMtimeMs: now,
      messages: [
        { ordinal: 0, role: 'user', content: 'Google Search Console reports 404 indexing errors on acmelabs.dev', createdAt: now - 86_400_000 * 5 },
        { ordinal: 1, role: 'assistant', content: 'Fixed broken routes, updated sitemap.xml, and deployed SEO metadata updates.', createdAt: now - 86_400_000 * 5 + 1000 },
      ],
    },
    {
      id: 'codex:a7b8c9d0-0007',
      source: 'codex',
      externalId: 'a7b8c9d0-0007',
      hostId: 'local',
      title: 'Where do LLMs struggle in quantom code gen benchmarks',
      summary: 'Outcome: Compiled guide on Qiskit transpiler pain points and quantum algorithm benchmarks.',
      workspace: 'C:/Repos/quantum-notes',
      gitBranch: null,
      model: 'gpt-5',
      filesTouched: ['Quantum-Benchmarks.md'],
      tags: ['codex'],
      hasBody: true,
      isSubagent: false,
      createdAt: now - 86_400_000 * 7,
      updatedAt: now - 86_400_000 * 7,
      sourcePath: '/synthetic/codex7.sqlite',
      sourceMtimeMs: now,
      messages: [
        { ordinal: 0, role: 'user', content: 'Where do LLMs strugle in quantom code gen and Qiskit transpiler circuits?', createdAt: now - 86_400_000 * 7 },
        { ordinal: 1, role: 'assistant', content: 'Saved Quantum-Benchmarks.md detailing Qiskit transpiler depth regressions and SabreLayout fixes.', createdAt: now - 86_400_000 * 7 + 1000 },
      ],
    },
    {
      id: 't3code:b8c9d0e1-0008',
      source: 't3code',
      externalId: 'b8c9d0e1-0008',
      hostId: 'local',
      title: 'Homelab Proxmox Infrastructure Overview',
      summary: 'Outcome: Audited Ansible hosts.yml and OpenTofu vms.tf for Proxmox node 192.0.2.10:8006.',
      workspace: 'C:/Repos/homelab-infra',
      gitBranch: 'main',
      model: 'gemini',
      filesTouched: ['ansible/hosts.yml', 'opentofu/vms.tf'],
      tags: ['t3code'],
      hasBody: true,
      isSubagent: false,
      createdAt: now - 86_400_000 * 8,
      updatedAt: now - 86_400_000 * 8,
      sourcePath: '/synthetic/statev2.sqlite',
      sourceMtimeMs: now,
      messages: [
        { ordinal: 0, role: 'user', content: 'Explain our Proxmox homelab repo structure and Tailscale access', createdAt: now - 86_400_000 * 8 },
        { ordinal: 1, role: 'assistant', content: 'Mapped ansible/hosts.yml and opentofu/vms.tf pointing to Proxmox web UI at 192.0.2.10:8006.', createdAt: now - 86_400_000 * 8 + 1000 },
      ],
    },
    {
      id: 'opencode:ses_c9d0e1f2',
      source: 'opencode',
      externalId: 'ses_c9d0e1f2',
      hostId: 'local',
      title: 'GLM connection diagnostic',
      summary: 'Outcome: Verified provider endpoint latency and streaming headers.',
      workspace: 'C:/Repos/diagnostics',
      gitBranch: null,
      model: 'glm-5',
      filesTouched: [],
      tags: ['opencode'],
      hasBody: true,
      isSubagent: false,
      createdAt: now - 86_400_000 * 9,
      updatedAt: now - 86_400_000 * 9,
      sourcePath: '/synthetic/opencode.db',
      sourceMtimeMs: now,
      messages: [
        { ordinal: 0, role: 'user', content: 'Run a connection diagnostic for this coding provider', createdAt: now - 86_400_000 * 9 },
        { ordinal: 1, role: 'assistant', content: 'Connection succeeded with healthy streaming latency.', createdAt: now - 86_400_000 * 9 + 1000 },
      ],
    },
  ];
}

const SUITE = [
  { cat: 'exact', query: 'Proxmox 192.0.2.10', expected: 't3code:b8c9d0e1-0008' },
  { cat: 'exact', query: 'GLM connection diagnostic', expected: 'opencode:ses_c9d0e1f2' },
  { cat: 'paraphrase', query: 'control T3 Code from my phone remotely', expected: 't3code:c3d4e5f6-0003' },
  { cat: 'paraphrase', query: 'move my claude code chat to a different computer', expected: 'claude-code:e5f6a7b8-0005' },
  { cat: 'paraphrase', query: 'make codex open links in Chrome instead of built-in browser', expected: 'codex:b2c3d4e5-0002' },
  { cat: 'synonym', query: 'web automation extension for controlling active tabs', expected: 't3code:d4e5f6a7-0004' },
  { cat: 'synonym', query: 'search engine optimization broken pages sitemap', expected: 'claude-code:f6a7b8c9-0006' },
  { cat: 'typo', query: 'quantom code gen benchmarks', expected: 'codex:a7b8c9d0-0007' },
  { cat: 'typo', query: 'proxmoc tailscale homelab', expected: 't3code:b8c9d0e1-0008' },
  { cat: 'typo', query: 'redesign acmelab landing page', expected: 'codex:a1b2c3d4-0001' },
  { cat: 'code_file', query: 'HeroCanvas.tsx NovaGate', expected: 'codex:a1b2c3d4-0001' },
  { cat: 'code_file', query: 'vms.tf hosts.yml', expected: 't3code:b8c9d0e1-0008' },
];

async function runMcpBench(tmpHome) {
  const t0 = performance.now();
  const child = spawn(process.execPath, [BIN_PATH, 'mcp'], {
    env: {
      ...process.env,
      T3MEMORY_HOME: tmpHome,
      T3MEMORY_MODELS_DIR: process.env.T3MEMORY_MODELS_DIR || path.join(os.homedir(), '.t3memory', 'models'),
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CODEX_HOME: path.join(tmpHome, '.codex'),
      T3CODE_HOME: path.join(tmpHome, '.t3'),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exitDone = new Promise((resolve) => child.once('exit', resolve));

  try {
    const pending = new Map();
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const res = pending.get(msg.id);
          pending.delete(msg.id);
          res(msg);
        }
      }
    });
    const rpc = (id, method, params = {}) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout ${method}`)), 15000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    await rpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'bench', version: '1.0.0' },
    });
    const coldInitMs = performance.now() - t0;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const toolsRes = await rpc(2, 'tools/list');
    const schemaChars = JSON.stringify(toolsRes.result.tools).length;

    const calls = [
      ['list', 'list', {}],
      ['search', 'search', { query: 'quantum benchmarks' }],
      ['read(outline)', 'read', { id: 'c:a1b2c3d4', mode: 'outline' }],
      ['read(focus)', 'read', { id: 'c:a1b2c3d4', focus: 'NovaGate', window: 2 }],
      ['context', 'context', { topic: 'acmelabs' }],
    ];
    const out = [];
    let id = 3;
    for (const [label, name, args] of calls) {
      const s = performance.now();
      const r = await rpc(id++, 'tools/call', { name, arguments: args });
      const ms = performance.now() - s;
      const text = r.result?.content?.[0]?.text ?? '';
      out.push({ label, ms: Number(ms.toFixed(1)), chars: text.length, estTokens: estTokens(text) });
    }

    return {
      coldInitMs: Number(coldInitMs.toFixed(1)),
      toolSchemaTokens: estTokens('x'.repeat(schemaChars)),
      calls: out,
    };
  } finally {
    child.kill();
    await exitDone;
  }
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3memory-bench-'));
  try {
    const dbPath = path.join(tmp, 'memory.sqlite');
    const db = new T3MemoryDatabase(dbPath);
    const engine = new T3MemoryEngine(db);
    const now = Date.now();

    db.upsertConversations(buildSyntheticCorpus(now));
    db.optimizeIndex(true);

    const embedRep = await engine.syncEmbeddings({ force: true });

    const runEval = async (useVectors) => {
      if (useVectors && db.getEmbeddingCount() > 0) {
        await engine.searchHybrid({ query: 'warmup', useVectors: true, limit: 1 });
      }
      let r1 = 0, r3 = 0, mrrSum = 0;
      const latencies = [];
      const misses = [];
      for (const tc of SUITE) {
        const t0 = performance.now();
        const hits = useVectors
          ? await engine.searchHybrid({ query: tc.query, useVectors: true, limit: 10 })
          : db.searchConversations({ query: tc.query, limit: 10 });
        latencies.push(performance.now() - t0);
        const rank = hits.findIndex((h) => h.conversation.id === tc.expected) + 1;
        if (rank === 1) r1++;
        if (rank >= 1 && rank <= 3) r3++;
        if (rank >= 1) mrrSum += 1 / rank;
        if (rank !== 1) misses.push({ query: tc.query, rank: rank || 'MISS' });
      }
      latencies.sort((a, b) => a - b);
      return {
        p50Ms: Number(latencies[Math.floor(latencies.length * 0.5)].toFixed(2)),
        recallAt1: `${r1}/${SUITE.length} (${((r1 / SUITE.length) * 100).toFixed(1)}%)`,
        recallAt3: `${r3}/${SUITE.length} (${((r3 / SUITE.length) * 100).toFixed(1)}%)`,
        mrr: Number((mrrSum / SUITE.length).toFixed(3)),
        nonRank1: misses,
      };
    };

    const lexicalOnly = await runEval(false);
    const hybridWithVectors = db.getEmbeddingCount() > 0 ? await runEval(true) : null;
    const ftsIntegrityOk = db.verifyFtsIntegrity();
    db.close();

    const mcpBench = await runMcpBench(tmp);

    console.log(
      JSON.stringify(
        {
          corpus: 'synthetic-10-convs-with-500-msg-megathread',
          ftsIntegrityOk,
          embedReport: embedRep,
          lexicalOnly,
          hybridWithVectors,
          mcpBench,
        },
        null,
        2,
      ),
    );

    // --assert: fail (exit 1) on retrieval or payload-budget regressions; used by CI.
    if (process.argv.includes('--assert')) {
      const failures = [];
      const r1 = (r) => Number(String(r.recallAt1).split('/')[0]);
      if (!ftsIntegrityOk) failures.push('FTS integrity check failed');
      if (r1(lexicalOnly) < SUITE.length - 1) failures.push(`lexical Recall@1 ${lexicalOnly.recallAt1} < ${SUITE.length - 1}/${SUITE.length}`);
      if (hybridWithVectors && r1(hybridWithVectors) < SUITE.length) {
        failures.push(`hybrid Recall@1 ${hybridWithVectors.recallAt1} < ${SUITE.length}/${SUITE.length}`);
      }
      for (const c of mcpBench.calls) {
        if (c.chars > 4500) failures.push(`MCP ${c.label} response ${c.chars} chars > 4500`);
      }
      if (failures.length) {
        console.error(`BENCH ASSERT FAILED:\n  - ${failures.join('\n  - ')}`);
        process.exitCode = 1;
      } else {
        console.error('bench assert: ok');
      }
    }
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // best-effort cleanup
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
