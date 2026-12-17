import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describeEmbedderStatus } from '../search/embeddings.js';
import { APP_VERSION } from '../shared/config.js';
import { redactSecrets } from '../shared/redact.js';
import { parseRelativeTimeRange } from '../shared/text.js';
import type { AgentSource, MemoryNote } from '../shared/types.js';
import type { T3MemoryEngine } from '../sync/engine.js';

export interface WebUiHandle {
  url: string;
  port: number;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 256 * 1024;

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>t3Memory — Local History & Memory Browser</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 128 128'%3E%3Crect width='128' height='128' rx='28' fill='%2309090B'/%3E%3Crect x='22' y='24' width='84' height='80' rx='14' fill='none' stroke='%23FAFAFA' stroke-width='7'/%3E%3Ccircle cx='36' cy='35' r='4.5' fill='%2334D399'/%3E%3Ccircle cx='64' cy='75' r='7' fill='%2334D399'/%3E%3C/svg%3E" />
<style>
  :root { --bg:#09090b; --panel:#111114; --panel2:#18181b; --border:#27272a; --text:#fafafa; --muted:#a1a1aa; --accent:#34d399; --danger:#f87171; --ok:#34d399; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background:var(--bg); color:var(--text); height:100vh; display:flex; flex-direction:column; }
  header { display:flex; align-items:center; gap:10px; padding:10px 16px; border-bottom:1px solid var(--border); background:var(--panel); }
  header h1 { margin:0; font-size:15px; font-weight:600; letter-spacing:-0.01em; }
  header .pill { font-size:12px; color:var(--muted); padding:2px 9px; border:1px solid var(--border); border-radius:999px; }
  header .spacer { flex:1; }
  button { background:var(--panel2); color:var(--text); border:1px solid var(--border); border-radius:7px; padding:6px 12px; cursor:pointer; font-size:13px; transition:border-color 0.15s; }
  button:hover { border-color:var(--accent); }
  button.primary { background:#059669; border-color:#10b981; color:#ffffff; font-weight:500; }
  button.danger { color:var(--danger); border-color:#5c2424; }
  button.active { background:#059669; border-color:#10b981; color:#ffffff; font-weight:500; }
  main { flex:1; display:grid; grid-template-columns: 380px 1fr; min-height:0; }
  aside { border-right:1px solid var(--border); display:flex; flex-direction:column; min-height:0; background:var(--panel); }
  .controls { padding:10px; border-bottom:1px solid var(--border); display:flex; flex-direction:column; gap:8px; }
  input, select, textarea { background:var(--bg); color:var(--text); border:1px solid var(--border); border-radius:6px; padding:7px 10px; font-size:13px; font-family:inherit; width:100%; }
  input:focus, select:focus, textarea:focus { outline:none; border-color:var(--accent); }
  .row { display:flex; gap:6px; }
  .list { flex:1; overflow:auto; }
  .item { padding:10px 12px; border-bottom:1px solid var(--border); cursor:pointer; }
  .item:hover, .item.sel { background:var(--panel2); }
  .item .title { font-weight:600; font-size:13px; margin-bottom:4px; line-height:1.3; }
  .item .meta { font-size:11px; color:var(--muted); display:flex; gap:8px; flex-wrap:wrap; }
  .item .sum { font-size:12px; color:#d4d4d8; margin-top:4px; line-height:1.35; }
  .badge { font-size:10px; padding:1px 6px; border-radius:4px; background:#052e23; border:1px solid #065f46; color:#34d399; }
  section.detail { overflow:auto; padding:18px 24px; }
  .empty { color:var(--muted); padding:40px 20px; text-align:center; }
  .msg { margin:12px 0; padding:12px 14px; border-radius:8px; border:1px solid var(--border); }
  .msg.user { background:#0d211b; border-color:#115e46; }
  .msg.assistant { background:var(--panel); }
  .msg .mhead { font-size:11px; color:var(--muted); margin-bottom:6px; display:flex; justify-content:space-between; }
  .msg pre { margin:0; white-space:pre-wrap; word-break:break-word; font-family:ui-monospace, Consolas, monospace; font-size:12.5px; line-height:1.5; }
  .mem-form { background:var(--panel); border:1px solid var(--border); border-radius:8px; padding:14px; margin-bottom:16px; display:grid; gap:8px; }
  .mem-card { background:var(--panel); border:1px solid var(--border); border-radius:8px; padding:12px 14px; margin-bottom:10px; }
  .mem-card.retired { opacity:0.6; }
  @media (max-width: 820px) { main { grid-template-columns: 1fr; } aside { max-height: 45vh; } }
</style>
</head>
<body>
<header>
  <svg width="24" height="24" viewBox="0 0 128 128" fill="none" aria-hidden="true">
    <rect width="128" height="128" rx="28" fill="#09090B" stroke="#27272A" stroke-width="4"/>
    <rect x="22" y="26" width="84" height="76" rx="14" stroke="#FAFAFA" stroke-width="7"/>
    <line x1="25" y1="48" x2="103" y2="48" stroke="#FAFAFA" stroke-width="5.5"/>
    <circle cx="36" cy="37" r="4.5" fill="#34D399"/>
    <rect x="47" y="33.5" width="24" height="7" rx="3.5" fill="#FAFAFA"/>
    <circle cx="38" cy="64" r="4.5" fill="#34D399"/>
    <rect x="49" y="60.5" width="42" height="7" rx="3.5" fill="#FAFAFA"/>
    <circle cx="38" cy="83" r="4.5" fill="#71717A"/>
    <rect x="49" y="79.5" width="32" height="7" rx="3.5" fill="#A1A1AA"/>
  </svg>
  <h1>t3Memory</h1>
  <span class="pill" id="statsPill">Loading…</span>
  <div class="spacer"></div>
  <button id="tabChats" class="active">Chats</button>
  <button id="tabMemories">Memories</button>
  <button id="syncBtn">Sync Now</button>
</header>
<main>
  <aside>
    <div class="controls">
      <input id="q" placeholder="Search conversations (hybrid FTS5 + vectors)…" />
      <div class="row">
        <select id="source"><option value="">All agents</option></select>
        <select id="when">
          <option value="">Any time</option>
          <option value="today">Today</option>
          <option value="yesterday">Yesterday</option>
          <option value="this-week">This week</option>
          <option value="30d">Last 30d</option>
        </select>
      </div>
    </div>
    <div class="list" id="list"></div>
  </aside>
  <section class="detail" id="detail"><div class="empty">Select a conversation or switch to Memories.</div></section>
</main>
<script>
const $ = (id) => document.getElementById(id);
const state = { tab: 'chats', selectedId: null, items: [], memories: [] };
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function fmtDate(ms) { return ms ? new Date(ms).toLocaleString() : ''; }

async function loadStatus() {
  const s = await (await fetch('/api/status')).json();
  $('statsPill').textContent = s.withBody + ' chats · ' + s.messages + ' msgs · ' + s.memories + ' memories';
  const sel = $('source');
  const prev = sel.value;
  sel.innerHTML = '<option value="">All agents</option>' + Object.keys(s.bySource).sort().map(k => '<option value="'+esc(k)+'">'+esc(k)+' ('+s.bySource[k].withBody+')</option>').join('');
  sel.value = prev;
}

async function loadChats() {
  const params = new URLSearchParams();
  if ($('q').value.trim()) params.set('q', $('q').value.trim());
  if ($('source').value) params.set('source', $('source').value);
  if ($('when').value) params.set('when', $('when').value);
  params.set('limit', '60');
  const data = await (await fetch('/api/conversations?' + params)).json();
  state.items = data.items || [];
  renderList();
}

function renderList() {
  if (state.tab !== 'chats') return;
  if (!state.items.length) { $('list').innerHTML = '<div class="empty">No matching conversations.</div>'; return; }
  $('list').innerHTML = state.items.map(c =>
    '<div class="item'+(state.selectedId===c.id?' sel':'')+'" data-id="'+esc(c.id)+'">' +
      '<div class="title"><span class="badge">'+esc(c.source)+'</span> ' + esc(c.cleanTitle || c.title) + '</div>' +
      '<div class="meta"><span>'+esc(c.shortId)+'</span><span>'+esc(fmtDate(c.updatedAt))+'</span><span>'+esc(c.messageCount)+'m</span>'+(c.workspace?'<span>'+esc(c.workspace.split('/').slice(-2).join('/'))+'</span>':'')+'</div>' +
      (c.snippet || c.cleanSummary || c.summary ? '<div class="sum">'+esc((c.snippet || c.cleanSummary || c.summary).slice(0, 180))+'</div>' : '') +
    '</div>'
  ).join('');
  $('list').querySelectorAll('.item').forEach(el => el.onclick = () => openChat(el.dataset.id));
}

async function openChat(id) {
  state.selectedId = id;
  renderList();
  $('detail').innerHTML = '<div class="empty">Loading transcript…</div>';
  const data = await (await fetch('/api/conversations/' + encodeURIComponent(id))).json();
  if (data.error) { $('detail').innerHTML = '<div class="empty">' + esc(data.error) + '</div>'; return; }
  const c = data.conversation;
  $('detail').innerHTML =
    '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:14px">' +
      '<div><h2 style="margin:0 0 6px 0">' + esc(c.cleanTitle || c.title) + '</h2>' +
      '<div style="font-size:12px;color:var(--muted)">' + esc(c.source) + ' · <code>' + esc(c.shortId) + '</code> · ' + esc(fmtDate(c.updatedAt)) + (c.workspace ? ' · ' + esc(c.workspace) : '') + (c.gitBranch ? ' · ' + esc(c.gitBranch) : '') + '</div></div>' +
      '<button class="danger" id="forgetBtn">Forget Chat</button>' +
    '</div>' +
    (data.messages || []).map(m =>
      '<div class="msg ' + esc(m.role) + '">' +
        '<div class="mhead"><span>#' + m.ordinal + ' · ' + esc(m.role.toUpperCase()) + (m.toolSummary ? ' · tools: ' + esc(m.toolSummary) : '') + '</span><span>' + esc(fmtDate(m.createdAt)) + '</span></div>' +
        '<pre>' + esc(m.content) + '</pre>' +
      '</div>'
    ).join('');
  $('forgetBtn').onclick = async () => {
    if (!confirm('Remove this conversation from t3Memory and prevent re-import?')) return;
    await fetch('/api/conversations/' + encodeURIComponent(c.id), { method: 'DELETE' });
    state.selectedId = null;
    $('detail').innerHTML = '<div class="empty">Conversation forgotten.</div>';
    await loadStatus();
    await loadChats();
  };
}

async function loadMemories() {
  const data = await (await fetch('/api/memories?all=1')).json();
  state.memories = data.memories || [];
  $('list').innerHTML = '<div class="empty">' + state.memories.length + ' memory note(s). Edit on the right.</div>';
  $('detail').innerHTML =
    '<div class="mem-form">' +
      '<strong>Save / Update Memory</strong>' +
      '<div class="row"><input id="mKey" placeholder="key (e.g. pref/testing)" /><select id="mCat"><option>fact</option><option>preference</option><option>decision</option><option>project</option><option>machine</option><option>workflow</option></select></div>' +
      '<input id="mTitle" placeholder="Short title" />' +
      '<textarea id="mContent" rows="3" placeholder="Memory content…"></textarea>' +
      '<div class="row"><input id="mSuper" placeholder="Supersedes key (optional)" /><button class="primary" id="mSave">Save Memory</button></div>' +
    '</div>' +
    state.memories.map(m =>
      '<div class="mem-card'+(m.supersededBy?' retired':'')+'">' +
        '<div style="display:flex;justify-content:space-between;align-items:center">' +
          '<div><span class="badge">'+esc(m.category)+'</span> <strong>'+esc(m.title)+'</strong> <code style="font-size:11px;color:var(--muted)">'+esc(m.key)+'</code>'+(m.supersededBy?' <span class="badge">retired by '+esc(m.supersededBy)+'</span>':'')+'</div>' +
          '<button class="danger" data-del="'+esc(m.key)+'">Delete</button>' +
        '</div>' +
        '<div style="margin-top:6px;font-size:13px;line-height:1.45">'+esc(m.content)+'</div>' +
      '</div>'
    ).join('');
  $('mSave').onclick = async () => {
    const body = { key: $('mKey').value.trim(), title: $('mTitle').value.trim(), content: $('mContent').value.trim(), category: $('mCat').value, supersedes: $('mSuper').value.trim() ? [$('mSuper').value.trim()] : [] };
    if (!body.key || !body.title || !body.content) return alert('key, title, and content are required.');
    await fetch('/api/memories', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) });
    await loadStatus();
    await loadMemories();
  };
  $('detail').querySelectorAll('[data-del]').forEach(btn => btn.onclick = async () => {
    await fetch('/api/memories/' + encodeURIComponent(btn.dataset.del), { method: 'DELETE' });
    await loadStatus();
    await loadMemories();
  });
}

let timer;
$('q').oninput = () => { clearTimeout(timer); timer = setTimeout(() => { if (state.tab === 'chats') loadChats(); }, 220); };
$('source').onchange = loadChats;
$('when').onchange = loadChats;
$('tabChats').onclick = () => { state.tab = 'chats'; $('tabChats').classList.add('active'); $('tabMemories').classList.remove('active'); loadChats(); };
$('tabMemories').onclick = () => { state.tab = 'memories'; $('tabMemories').classList.add('active'); $('tabChats').classList.remove('active'); loadMemories(); };
$('syncBtn').onclick = async () => { $('syncBtn').textContent = 'Syncing…'; await fetch('/api/sync', { method: 'POST' }); $('syncBtn').textContent = 'Sync Now'; await loadStatus(); if (state.tab === 'chats') await loadChats(); };

loadStatus().then(loadChats);
</script>
</body>
</html>`;

export async function startWebUiServer(
  engine: T3MemoryEngine,
  opts?: { host?: string; port?: number },
): Promise<WebUiHandle> {
  const host = opts?.host ?? '127.0.0.1';
  const port = opts?.port ?? 3737;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host || `${host}:${port}`}`);
      const pathname = url.pathname;

      if (req.method === 'GET' && pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(INDEX_HTML);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        const stats = engine.db.getStats();
        sendJson(res, 200, {
          version: APP_VERSION,
          embedder: describeEmbedderStatus(),
          chunks: engine.db.getChunkCount(),
          ...stats,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/conversations') {
        const q = url.searchParams.get('q')?.trim() || '';
        const source = (url.searchParams.get('source')?.trim() || undefined) as AgentSource | undefined;
        const workspace = url.searchParams.get('workspace')?.trim() || undefined;
        const file = url.searchParams.get('file')?.trim() || undefined;
        const branch = url.searchParams.get('branch')?.trim() || undefined;
        const when = url.searchParams.get('when')?.trim() || undefined;
        const range = when ? parseRelativeTimeRange(when) : null;
        const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 50) || 50, 200));
        const offset = Math.max(0, Number(url.searchParams.get('offset') || 0) || 0);

        if (q) {
          const hits = await engine.searchHybrid({
            query: q,
            source,
            workspace,
            file,
            branch,
            sinceMs: range?.sinceMs,
            untilMs: range?.untilMs,
            limit,
          });
          sendJson(res, 200, {
            mode: 'search',
            items: hits.map((h) => ({
              ...h.conversation,
              summary: redactSecrets(h.conversation.summary),
              cleanSummary: h.conversation.cleanSummary ? redactSecrets(h.conversation.cleanSummary) : null,
              score: h.score,
              snippet: h.snippets[0]?.snippet ?? null,
            })),
          });
        } else {
          const rows = engine.db.listConversations({
            source,
            workspace,
            file,
            branch,
            sinceMs: range?.sinceMs,
            untilMs: range?.untilMs,
            limit,
            offset,
          });
          sendJson(res, 200, {
            mode: 'list',
            items: rows.map((c) => ({
              ...c,
              summary: redactSecrets(c.summary),
              cleanSummary: c.cleanSummary ? redactSecrets(c.cleanSummary) : null,
            })),
          });
        }
        return;
      }

      if (pathname.startsWith('/api/conversations/')) {
        const id = decodeURIComponent(pathname.slice('/api/conversations/'.length));
        if (req.method === 'GET') {
          const out = engine.db.readConversation({
            conversationId: id,
            turnLimit: 200,
            maxCharsPerMessage: 8000,
          });
          if (!out) {
            sendJson(res, 404, { error: `Conversation not found: ${id}` });
            return;
          }
          sendJson(res, 200, out);
          return;
        }
        if (req.method === 'DELETE') {
          const out = engine.db.forgetConversation(id);
          sendJson(res, 200, out);
          return;
        }
      }

      if (req.method === 'GET' && pathname === '/api/memories') {
        const q = url.searchParams.get('q')?.trim() || undefined;
        const includeSuperseded = url.searchParams.get('all') === '1';
        const memories = engine.db.listMemories({ query: q, includeSuperseded, limit: 200 });
        sendJson(res, 200, { memories });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/memories') {
        const body = await readJsonBody(req);
        const key = typeof body.key === 'string' ? body.key.trim() : '';
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        const content = typeof body.content === 'string' ? body.content.trim() : '';
        if (!key || !title || !content) {
          sendJson(res, 400, { error: 'key, title, and content are required' });
          return;
        }
        const saved = engine.db.saveMemory({
          key,
          title: redactSecrets(title),
          content: redactSecrets(content),
          category: (typeof body.category === 'string' ? body.category : 'fact') as MemoryNote['category'],
          workspace: typeof body.workspace === 'string' ? body.workspace : null,
          supersedes: Array.isArray(body.supersedes)
            ? body.supersedes.filter((s): s is string => typeof s === 'string')
            : [],
        });
        sendJson(res, 200, saved);
        return;
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/memories/')) {
        const key = decodeURIComponent(pathname.slice('/api/memories/'.length));
        const deleted = engine.db.deleteMemory(key);
        sendJson(res, 200, { key, deleted });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sync') {
        const rep = engine.syncAll({ force: false });
        engine.afterSync(rep);
        sendJson(res, 200, rep);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  return {
    url: `http://${host}:${boundPort}`,
    port: boundPort,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}
