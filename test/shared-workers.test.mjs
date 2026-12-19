import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  T3MemoryDatabase, T3MemoryEngine, closeSourceMonitor, computeFingerprints, disposeLocalEmbedder,
  getEmbedderStatus, isEmbedderLoaded, sourceMonitor, startEmbedDaemon,
} from '../dist/lib.mjs';
import { cleanupTempDir, hermeticEnv, makeConv, makeTempDir } from './helpers.mjs';

function setup(t, embed) {
  const tmp = makeTempDir();
  const saved = { ...process.env };
  const models = process.env.T3MEMORY_MODELS_DIR || path.join(os.homedir(), '.t3memory', 'models');
  Object.assign(process.env, hermeticEnv(tmp, {
    T3MEMORY_MODELS_DIR: models, T3MEMORY_DISABLE_EMBEDDINGS: embed ? '0' : '1',
    T3MEMORY_DISABLE_EMBED_DAEMON: '0', T3MEMORY_MCP_SERVER: '1',
  }));
  const engines = Array.from({length:5}, () => new T3MemoryEngine(new T3MemoryDatabase(path.join(tmp,'db.sqlite'))));
  t.after(async () => {
    await disposeLocalEmbedder();
    for (const {db} of engines) {
      closeSourceMonitor(db);
      db.close();
    }
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env,saved);
    cleanupTempDir(tmp);
  });
  return {tmp,engines,db:engines[0].db};
}

test('five clients share one indexing worker and daemon with identical vector bytes', async t => {
  if (!getEmbedderStatus().available || process.env.T3MEMORY_DISABLE_EMBEDDINGS === '1') return t.skip();
  const {db,engines} = setup(t,true);
  db.upsertConversations([makeConv('codex','shared',{messages:Array.from({length:32},(_,ordinal)=>({
    ordinal,role:ordinal%2?'assistant':'user',content:'Database migration '+ordinal,createdAt:1000+ordinal,
  }))})]);
  const daemon = await startEmbedDaemon();
  try {
    const reports = await Promise.all(engines.map(e=>e.scheduleEmbeddings()));
    assert.equal(reports.filter(Boolean).length,1);
    assert.equal(reports.find(Boolean).embedded,1);
    assert.ok(isEmbedderLoaded(),'the shared daemon handled worker inference');
    assert.equal(db.hasPendingEmbeddings(),false);
    assert.equal(await engines[0].scheduleEmbeddings(),null);
  } finally { await daemon.close(); }
  const bytes = () => ['embeddings','chunk_embeddings'].map(table =>
    db.db.prepare('SELECT text_hash, vector FROM '+table+' ORDER BY rowid').all());
  const actual = bytes();
  assert.equal(actual[1].length,6);
  assert.equal((await engines[0].syncEmbeddings({force:true})).embedded,1);
  assert.deepEqual(bytes(),actual);
});

test('periodic worker imports extras for concurrent clients and preserves unchanged exports',async t=>{
  const {tmp,db,engines}=setup(t,false);
  const notes=path.join(tmp,'notes');
  fs.mkdirSync(notes);
  fs.writeFileSync(path.join(notes,'a.md'),'# Migration tips\nUse a consistent snapshot.');
  fs.writeFileSync(path.join(tmp,'config.json'),JSON.stringify({
    extraSources:[{id:'extra',kind:'markdown-dir',path:notes,label:'notes'}],
  }));
  db.upsertConversations([makeConv('codex','seed')]);
  db.setMeta('source_fingerprints',JSON.stringify(computeFingerprints()));
  for(const e of engines)e.ensureFresh();
  for(let i=0;i<500 && engines.some(e=>e.backgroundSyncScheduled);i++)await delay(20);
  assert.ok(sourceMonitor(db).recentFullSync(Date.now(),60000));
  assert.equal(db.getStats().withBody,2);
  const out=path.join(tmp,'MEMORY.md');
  db.exportMemoryMarkdown();
  fs.utimesSync(out,100,100);
  db.exportMemoryMarkdown();
  assert.equal(fs.statSync(out).mtimeMs,100000);
  fs.writeFileSync(out,'damaged');
  db.exportMemoryMarkdown();
  assert.match(fs.readFileSync(out,'utf8'),/^# t3Memory/);
});
