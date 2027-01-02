import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {FakeHost} from './fakes.mjs';
import {createHash} from 'node:crypto';

const [accountCount=500,actionsPerAccount=200]=process.argv.slice(2,4).map(Number);
const root=process.argv[4];
const source=root && !root.startsWith('--')?pathToFileURL(resolve(root,'src')+'/'):new URL('../../src/',import.meta.url);
const {openStore}=await import(new URL('db/open.mjs',source).href);
const {syncAccounts}=await import(new URL('db/catalog.mjs',source).href);
const {apiHandler}=await import(new URL('http/routes.mjs',source).href);
const indexed=!process.argv.includes('--without-indexes');
const withReload=process.argv.includes('--reload');
const db=openStore(':memory:');
const host=new FakeHost(),now=()=>Date.UTC(2026,11,3);
const catalog=Array.from({length:accountCount},(_,index)=>({...host.rows[0],accountKey:`bench-${index}`,hostId:`bench-${index}`,label:`Benchmark ${index}`,observedOn:false}));
try{
  if(!indexed)db.exec('DROP INDEX IF EXISTS action_latest_enable; DROP INDEX IF EXISTS history_latest_scheduled');
  syncAccounts(db,catalog,'benchmark');
  const add=db.query(`INSERT INTO route_actions(action_id,account_key,origin,desired_on,intent_rev,worker_epoch,before_on,status,created_at,reason_code)
    VALUES (?,?,'auto',1,0,1,0,'confirmed',?,'synthetic')`);
  db.transaction(()=>{
    for(const {accountKey} of catalog)for(let revision=0;revision<actionsPerAccount;revision++)add.run(`${accountKey}/${revision}`,accountKey,revision);
  })();
  let engine={catalog,reload:async()=>catalog,statusByKey:new Map(),window:{waiters:new Set()}};
  if(withReload){
    const {Engine}=await import(new URL('runtime/engine.mjs',source).href);
    host.instance='benchmark';
    host.rows=catalog;
    engine=new Engine(db,host,{now});
  }
  const route=apiHandler({db,host,now,sessions:{has:()=>true},engine},3468);
  const url=new URL('http://127.0.0.1:3468/api/overview');
  const timings=[];
  Bun.gc(true);
  const baseline=process.memoryUsage();
  let sampledRss=baseline.rss,sampledHeap=baseline.heapUsed,payload;
  for(let iteration=0;iteration<9;iteration++){
    const start=performance.now(),response=await route(new Request(url),url);
    payload=await response.text();
    timings.push(performance.now()-start);
    const memory=process.memoryUsage();
    sampledRss=Math.max(sampledRss,memory.rss);sampledHeap=Math.max(sampledHeap,memory.heapUsed);
    const result=JSON.parse(payload);
    if(response.status!==200 || !result.online || result.accounts.length!==accountCount)throw Error('invalid_benchmark_response');
  }
  timings.shift();timings.sort((left,right)=>left-right);
  Bun.gc(true);
  console.log(JSON.stringify({indexed,withReload,accountCount,actionsPerAccount,p50Ms:(timings[3]+timings[4])/2,maxMs:timings.at(-1),
    responseBytes:Buffer.byteLength(payload),responseSha256:createHash('sha256').update(payload).digest('hex'),
    sqlitePageBytes:db.query('PRAGMA page_count').get().page_count*db.query('PRAGMA page_size').get().page_size,
    rssBeforeBytes:baseline.rss,sampledRssBytes:sampledRss,heapBeforeBytes:baseline.heapUsed,sampledHeapBytes:sampledHeap,heapAfterGcBytes:process.memoryUsage().heapUsed}));
}finally{db.close();}
