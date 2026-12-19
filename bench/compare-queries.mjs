/** Save the reference build as dist/before-queries.mjs before rebuilding.
 * Run with node bench/compare-queries.mjs. No chat text is printed. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const home = process.env.T3MEMORY_HOME || path.join(os.homedir(), '.t3memory');
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'t3memory-queries-'));
process.env.T3MEMORY_MODELS_DIR ||= path.join(home,'models');
process.env.T3MEMORY_HOME = dir;
process.env.T3MEMORY_DISABLE_EMBED_DAEMON = '1';
const clock = Date.now;
const fixed = clock();
const snapshot = path.join(dir,'snapshot.sqlite');
async function measure(name) {
  const api = await import('../dist/'+name+'.mjs');
  const file = path.join(dir,name+'.sqlite');
  fs.copyFileSync(snapshot,file);
  const db = new api.T3MemoryDatabase(file);
  const engine = new api.T3MemoryEngine(db,{backgroundEmbed:false});
  const client = new Client({name:'benchmark',version:'1'});
  const server = api.createT3MemoryMcpServer(engine);
  const [a,b] = InMemoryTransport.createLinkedPair();
  const results = {};
  try {
    await server.connect(b);
    await client.connect(a);
    // Measure requests inside the normal freshness interval on a frozen snapshot.
    Date.now=()=>fixed;
    engine.lastDirtyCheckAt=engine.lastAutoSyncAt=fixed;
    const {id,message_count}=db.db.prepare('SELECT id,message_count FROM conversations WHERE has_body=1 ORDER BY message_count DESC LIMIT 1').get();
    console.log(name,'longest thread',message_count);
    const workloads = [
      ['memory',{action:'get'}],['list',{limit:10}],
      ['read',{id,fromEnd:true,turnLimit:4}],['read',{id,around:Math.floor(message_count/2)}],
      ['search',{query:'how to lower laptop resource consumption'}],
      ['context',{topic:'memory',limit:4}],['read',{id,mode:'outline'}],
    ];
    for(const [i,[tool,args]] of workloads.entries()){
      const call = async () => {
        const r=await client.callTool({name:tool,arguments:args});
        assert.ok(!r.isError);
        return createHash('sha256').update(JSON.stringify(r.content)).digest('hex');
      };
      results[i]=await call();
      const n=i<4?100:16;
      const t=performance.now(),cpu=process.cpuUsage();
      for(let j=0;j<n;j++)assert.equal(await call(),results[i]);
      const used=process.cpuUsage(cpu);
      console.log(args.mode || tool,((performance.now()-t)/n).toFixed(3),'ms',((used.user+used.system)/1000/n).toFixed(3),'CPU ms');
    }
    for(const q of ['sqlite','workspace','memory','embeddigns','memory']){
      const r=await client.callTool({name:'search',arguments:{query:q}});
      assert.ok(!r.isError);
      results[q]=createHash('sha256').update(JSON.stringify(r.content)).digest('hex');
    }
    return results;
  } finally {
    Date.now=clock;
    await client.close();
    await server.close();
    db.close();
    await api.disposeLocalEmbedder();
  }
}
try {
  const src=new DatabaseSync(path.join(home,'memory.sqlite'),{readOnly:true});
  try {await backup(src,snapshot);} finally {src.close();}
  const before=await measure('before-queries');
  assert.deepEqual(await measure('lib'),before);
  console.log('All MCP responses matched.');
} finally {fs.rmSync(dir,{recursive:true,force:true,maxRetries:5});}
