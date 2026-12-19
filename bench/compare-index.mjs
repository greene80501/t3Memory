/** Before editing, save a baseline build as dist/baseline.mjs. Rebuild, then
 * run node bench/compare-index.mjs. Only temporary copies receive writes. */
import { makeConv } from '../test/helpers.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const [, , variant, file, clock] = process.argv;
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
if (!variant) {
  const home = process.env.T3MEMORY_HOME || path.join(os.homedir(), '.t3memory');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3memory-compare-'));
  try {
    const src = new DatabaseSync(path.join(home, 'memory.sqlite'), {readOnly:true});
    const snapshot = path.join(dir,'snapshot.sqlite');
    try { await backup(src, snapshot); } finally { src.close(); }
    const now = Date.now();
    const runs = ['baseline','lib'].map(name => {
      const db = path.join(dir,name+'.sqlite');
      fs.copyFileSync(snapshot,db);
      const result = spawnSync(process.execPath,[fileURLToPath(import.meta.url),name,db,String(now)], {
        encoding:'utf8', env:{...process.env,T3MEMORY_HOME:dir,T3MEMORY_DISABLE_EMBED_DAEMON:'1',
          T3MEMORY_MODELS_DIR:process.env.T3MEMORY_MODELS_DIR || path.join(home,'models')},
      });
      if (result.status !== 0) throw Error(result.stderr);
      const report = JSON.parse(result.stdout);
      const {outputs,...metrics} = report;
      console.log(name,metrics);
      return outputs;
    });
    for (const key of Object.keys(runs[0])) assert.deepEqual(runs[1][key],runs[0][key],key);
    console.log('All output digests match.');
  } finally {
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:5});
  }
} else {
  const api = await import('../dist/'+variant+'.mjs');
  const db = new api.T3MemoryDatabase(file);
  const engine = new api.T3MemoryEngine(db,{backgroundEmbed:false});
  // Keep both variants on the same frozen snapshot even if a live agent writes.
  engine.ensureFresh = () => {};
  const metrics = {outputs:{}};
  const times = async (key,n,fn) => {
    const ms = [];
    const cpu = process.cpuUsage();
    for(let i=0;i<n;i++){
      const start=performance.now();
      await fn(i);
      ms.push(performance.now()-start);
    }
    const used=process.cpuUsage(cpu);
    metrics[key]={medianMs:+ms.sort((a,b)=>a-b)[n>>1].toFixed(4),cpuMsPerCall:+((used.system+used.user)/n/1000).toFixed(3)};
  };
  const pass = async () => {
    const rep = await engine.syncEmbeddings();
    assert.ifError(rep.error);
    return [rep.totalEligible,rep.embedded,rep.skipped,rep.chunksEmbedded];
  };
  try {
    await times('first',1,async()=>{metrics.outputs.first=await pass()});
    await times('unchanged',7,async()=>{metrics.outputs.idle=await pass()});
    metrics.rssAfterIdleMiB=Math.round(process.memoryUsage().rss/1048576);
    metrics.modelAfterIdle=api.isEmbedderLoaded();
    await times('readable',101,()=>db.hasReadableConversation?.() ?? db.getStats().withBody>0);
    const rows=[];
    for(let offset=0;;offset+=1000){
      const batch=db.listConversations({limit:1000,offset,includeCatalogOnly:false});
      rows.push(...batch);
      if(batch.length<1000)break;
    }
    const outlines=createHash('sha256');
    for(const c of rows) for(const limit of [6,24]) outlines.update(JSON.stringify(db.getConversationOutline(c.id,limit)));
    metrics.conversations=rows.length;
    metrics.outputs.outlines=outlines.digest('hex');
    const short=rows.find(c=>c.messageCount<=25);
    const long=rows.find(c=>c.messageCount>25);
    for(const [label,c] of [['short',short],['long',long]]) {
      if(!c)continue;
      await times(label,5,async i=>{
        db.setCleanMetadata(c.id,'Benchmark '+label+' '+i,'Repeated metadata edit '+i);
        metrics.outputs[label+i]=await pass();
      });
    }
    const messages = Array.from({length:30},(_,ordinal)=>({
      ordinal, role:ordinal%2?'assistant':'user', createdAt:Number(clock)+ordinal, content:'SQLite example '+ordinal,
    }));
    await times('append',5,async i=>{
      messages.push({ordinal:messages.length,role:'user',content:'Append test '+i,createdAt:Number(clock)+messages.length});
      db.upsertConversations([makeConv('codex','index-benchmark',{messages,updatedAt:Number(clock)+i})]);
      metrics.outputs['append'+i]=await pass();
    });
    for(const table of ['embeddings','chunk_embeddings']){
      const order=table==='embeddings'?'conversation_id':'conversation_id,chunk_index';
      const hash=createHash('sha256');
      for(const row of db.db.prepare('SELECT * FROM '+table+' ORDER BY '+order).iterate()){
        delete row.updated_at;
        hash.update(JSON.stringify(row));
      }
      metrics.outputs[table]=hash.digest('hex');
    }
    const realNow=Date.now;
    Date.now=()=>Number(clock);
    try {
      for(const query of ['memory','t3memory','embeddigns','"sqlite"','how to lower laptop resource consumption','xyzzy987321','']){
        const hits=await engine.searchHybrid({query});
        metrics.outputs[query]=digest(hits);
        metrics.outputs['filtered'+query]=digest(await engine.searchHybrid({query,source:'codex',forceVectors:true}));
      }
      metrics.outputs.context=digest(await engine.getProjectContext({topic:'memory',limit:4}));
      if(long) metrics.outputs.focus=await engine.resolveFocusOrdinal(long.id,'database performance');
      await times('hybrid',9,()=>engine.searchHybrid({query:'how to lower laptop resource consumption'}));
    } finally {Date.now=realNow}
    metrics.peakMiB=Math.round(process.resourceUsage().maxRSS/1024);
    console.log(JSON.stringify(metrics));
  } finally {db.close();await api.disposeLocalEmbedder()}
}
