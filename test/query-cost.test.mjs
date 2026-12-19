import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createT3MemoryMcpServer, T3MemoryDatabase, T3MemoryEngine } from '../dist/lib.mjs';
import { cleanupTempDir, makeConv, makeTempDir } from './helpers.mjs';

function setup(t) {
  const dir = makeTempDir();
  const file = path.join(dir,'test.sqlite');
  const db = new T3MemoryDatabase(file);
  const writer = new T3MemoryDatabase(file);
  const engine = new T3MemoryEngine(db,{backgroundEmbed:false});
  engine.ensureFresh = () => {};
  t.after(() => { writer.close(); db.close(); cleanupTempDir(dir); });
  return {db,writer,engine};
}

test('MCP memory and list reuse formatted text and invalidate on either connection', async t => {
  const {db,writer,engine} = setup(t);
  const client = new Client({name:'read-test',version:'1'});
  const server = createT3MemoryMcpServer(engine);
  const [a,b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  const call = async (name,args) => {
    const response = await client.callTool({name,arguments:args});
    assert.ok(!response.isError);
    return response.content[0].text;
  };
  try {
    const note = {key:'check',title:'check',category:'fact',content:'original'};
    writer.saveMemory(note);
    let reads = 0;
    const list = db.listMemories.bind(db);
    db.listMemories = opts => { reads++; return list(opts); };
    const get = () => call('memory',{action:'get'});
    assert.match(await get(),/original/);
    assert.match(await get(),/original/);
    assert.equal(reads,1);
    writer.saveMemory({...note,content:'replacement'});
    assert.match(await get(),/replacement/);
    db.deleteMemory(note.key);
    assert.doesNotMatch(await get(),/replacement/);
    assert.match(await call('list',{}),/0\/0 readable/);
    const c = makeConv('codex','orange');
    writer.upsertConversations([c]);
    assert.match(await call('list',{}),/orange/);
    assert.doesNotMatch(await call('list',{source:'claude-code'}),/orange/);
    db.forgetConversation(c.id);
    assert.doesNotMatch(await call('list',{}),/orange/);
  } finally { await client.close(); await server.close(); }
});

test('indexed reads match array slicing with gaps, hidden tools and fractional windows',t=>{
  const {db}=setup(t);
  const messages=Array.from({length:800},(_,i)=>({
    ordinal:i*3,role:['user','tool','assistant','user'][i%4],content:'row '+i,createdAt:100+i,
  }));
  const c=makeConv('codex','pages',{messages});
  db.upsertConversations([c]);
  for(const includeTools of [true,false]){
    const rows=messages.filter(m=>includeTools || m.role!=='tool');
    for(const offset of [0,1,13,4.5,9999])for(const fromEnd of [true,false]){
      const res=db.readConversation({conversationId:c.id,includeTools,offset,fromEnd,turnLimit:3});
      const end=fromEnd?Math.max(0,rows.length-offset):offset+6;
      assert.equal(res.totalMessages,rows.length);
      assert.deepEqual(res.messages.map(m=>m.ordinal),rows.slice(Math.max(0,end-6),end).map(m=>m.ordinal));
    }
    for(const around of [-1,0,3,77,2100,9999])for(const window of [2,2.5]){
      const res=db.readConversation({conversationId:c.id,includeTools,around,window});
      const i=rows.findIndex(m=>m.ordinal>=around);
      const pos=i<0?rows.length-1:i;
      assert.deepEqual(res.messages.map(m=>m.ordinal),rows.slice(Math.max(0,pos-window),pos+window+1).map(m=>m.ordinal));
    }
  }
  for(const n of [4,6,24,60])assert.deepEqual(db.sampleOutline(c.id,n,true),db.sampleOutline(c.id,n,false));
});

test('mutating a returned snippet cannot poison another query or survive forget',t=>{
  const {db,writer}=setup(t);
  const c=makeConv('codex','parrot');
  writer.upsertConversations([c]);
  const search=()=>db.prepareHybridSearch({query:'parrot'}).hits;
  const hits=search();
  assert.ok(hits[0].snippets.length);
  hits[0].snippets[0].snippet='corrupted';
  assert.notEqual(search()[0].snippets[0].snippet,'corrupted');
  writer.forgetConversation(c.id);
  assert.deepEqual(search(),[]);
});

test('concurrent queries share inference, isolate models and retry after failure',async t=>{
  const {engine}=setup(t);
  const previous=process.env.T3MEMORY_DISABLE_EMBEDDINGS;
  t.after(()=>{
    if(previous===undefined)delete process.env.T3MEMORY_DISABLE_EMBEDDINGS;
    else process.env.T3MEMORY_DISABLE_EMBEDDINGS=previous;
  });
  process.env.T3MEMORY_DISABLE_EMBEDDINGS='0';
  const cache=engine.queries;
  let calls=0;
  const run=async()=>new Float32Array([++calls]);
  const batch=await Promise.all(Array.from({length:10},()=>cache.get('test','model',run)));
  assert.equal(calls,1);
  assert.ok(batch.every(v=>v[0]===1));
  assert.equal((await cache.get('test','other',run))[0],2);
  assert.equal(await cache.get('retry','model',async()=>null),null);
  await assert.rejects(cache.get('retry','model',async()=>{throw Error('offline');}),/offline/);
  assert.equal((await cache.get('retry','model',run))[0],3);
  for(let i=0;i<20;i++)await cache.get('item '+i,'model',run);
  assert.equal(cache.entries.size,16);
  assert.equal((await cache.get('test','model',run))[0],24);
  process.env.T3MEMORY_DISABLE_EMBEDDINGS='1';
  assert.equal(await cache.get('test','model',run),null);
});
