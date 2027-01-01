import {test,expect} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {appState,saveSettings,selectAccounts} from '../src/db/catalog.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {MagpieHost} from '../src/host/magpie.mjs';
import {readQuotaCard} from '../src/host/eligibility.mjs';
import {admitConversation} from '../src/http/admission.mjs';
import {warmNext} from '../src/runtime/warmup.mjs';
import {FakeClock,FakeHost} from './support/fakes.mjs';
import {ProbeMonitor} from '../src/runtime/monitor.mjs';
import {quotaEstimates} from '../src/host/quota-estimates.mjs';
import {recordTrials,trialReport} from '../src/db/quota-trials.mjs';

const minute=60000;

async function lab(run,patch={}){
  const db=openStore(':memory:'),host=new FakeHost(),clock=new FakeClock();
  const engine=new Engine(db,host,{now:clock.now,render:async()=>null});
  const save=values=>saveSettings(db,appState(db).config_rev,values,clock.now());
  const tick=async(count=4)=>{
    for(let step=0;step<count;step++){
      await engine.tick();
      while(engine.running.size)await Promise.all(engine.running);
    }
  };
  const active=()=>host.rows.filter(row=>row.observedOn).map(row=>row.accountKey);
  const submit=async(accountKey)=>{
    engine.submit({source:'manual',mode:'quality',accountKey,requestId:crypto.randomUUID()});
    await tick();
  };
  const send=()=>admitConversation({engine,db,host,credentials:{key:async()=>'lab'},retryWaitMs:1500},new Request('http://localhost/v1/responses',{
    method:'POST',headers:{authorization:'Bearer lab','x-magpie-session':'demo'},body:JSON.stringify({model:'gpt-test',input:'test'})}));
  try{
    const rows=await engine.reload();
    save({singleAccount:true,model:'gpt-test',effort:'medium',probe:true,candy:false,htmlAuto:false,qualityMinutes:30,
      restMinutes:60,minimumRestMinutes:15,observationMinutes:5,observationFailureBuckets:1,...patch});
    selectAccounts(db,appState(db).config_rev,['A','B'],rows,clock.now());
    await run({db,clock,host,tick,active,submit,save,engine,send});
  }finally{await engine.stop();db.close();}
}

function quotaCard(account,time,used){
  return {provider:'codex',user:account.user,readAt:new Date(time).toISOString(),windows:[{name:'5 hours',used},{name:'7 days',used:12}]};
}

for(const mode of ['fresh','cached'])test('Q1 five-second polling detects a spent account '+mode,()=>lab(async({engine,tick,clock,host,active,submit})=>{
  await tick();await submit('B');clock.advance(2*minute);
  const initial=clock.now(),calls=[];
  const adapter=new MagpieHost({now:clock.now,key:async()=>'lab',fetcher:async(url,options)=>{
    const path=new URL(url).pathname;
    if(path.endsWith('/providers'))return Response.json({providers:[{id:'codex',off:false,account:{agent:'codex',logins:host.rows.map(row=>({agent:'codex',user:row.user}))}}]});
    calls.push([clock.now()-initial,options.method]);
    const old=mode==='cached' && options.method==='GET';
    return Response.json({data:[quotaCard(host.rows[0],old?initial:clock.now(),old||clock.now()===initial?90:100)]});
  }});
  host.eligibility=async(account,...args)=>account.accountKey==='A'?adapter.eligibility(account,...args):structuredClone(host.status);
  await tick();expect(active()).toEqual(['A']);
  const samples=[];
  for(let index=1;index<=11;index++){
    clock.advance(5000);await tick(3);
    samples.push([index*5,engine.statusByKey.get('A')?.quota.five.used,active().join('')]);
  }

  expect(calls.filter(call=>call[1]==='POST').length).toBe(mode==='cached'?1:0);
  expect(samples[0][2]).toBe('B');
}));
test('M1 empty responses preserve score',()=>lab(async({host,engine,clock})=>{
 const monitor=new ProbeMonitor(engine);
 const run=async()=>{monitor.start('A','deep');await monitor.drain();return monitor.detail('A');};
 host.textReply={outcome:'completed',text:'null'};
 const original=(await run()).deep;
 clock.advance(1000);host.runPinned=async()=>({outcome:'unknown'});

 const result=await run();
 expect(result.deepAttempt).toMatchObject({valid:0,complete:false});
 for(let attempt=0;attempt<20;attempt++){
   clock.advance(1000);
   expect((await run()).deep).toEqual(original);
 }
 expect(original.valid).toBe(20);expect(result.deep).toEqual(original);
},{singleAccount:false}));
test('T1 unverified zero ledger',()=>lab(async({host,db,clock})=>{
 const account=host.rows[0],start=clock.now()-minute,resetAt=start+300*minute;
 let reads=0;
 const ledger=[{t:new Date(start+1000).toISOString(),provider:'codex',providerAccount:account.user,status:200,priced:true,cost:1,in:100,out:10}];
 const estimates=quotaEstimates(async()=>{reads++;return {rows:ledger,total:ledger.length,offset:0};},clock.now,(samples,time)=>recordTrials(db,samples,time));
 for(const used of [0,50,100]){
 if(used===100)ledger.unshift({...ledger[0],t:new Date(clock.now()).toISOString()});
 estimates([account],new Map([['A',{quota:{report:{readAt:clock.now(),windows:[{label:'5 小时',used,resetAt}]}}}]]));await Bun.sleep(0);clock.advance(minute);
 }
 const report=trialReport(db,clock.now()).windows.five;

 expect(reads).toBe(3);
 expect(report.cycles).toEqual({unmatched:1});
 expect(report.scores).toEqual([]);
}));

for(const code of ['usage_limit_reached','rate_limit_exceeded'])test('Q2 remember quota rejection even after the retry budget is spent '+code,()=>lab(async({engine,tick,host,send,submit})=>{
  await tick();await submit('B');
  const calls=[];
  host.forwardConversation=async target=>{
    calls.push(target.accountKey);
    return Response.json({error:{type:calls.length===1?'usage_limit_reached':code}},{status:429});
  };
  const first=await send();await first.text();
  const firstCalls=[...calls],excluded=['A','B'].filter(key=>engine.single.recentlyRejected(key));
  const next=await send();await next.text();
  expect(first.status).toBe(429);
  expect(calls.slice(firstCalls.length)).toEqual(code==='usage_limit_reached'?[]:['B']);

  expect(firstCalls).toEqual(['A','B']);
  expect(excluded).toEqual(code==='usage_limit_reached'?['A','B']:['A']);
}));

for(const mode of ['valid','absent','invalid'])test('W1 warmup only on demonstrably idle windows '+mode,()=>lab(async({engine,db,clock,host,save})=>{
  save({warmWeek:false});
  db.exec("INSERT INTO warmups(account_key,enabled) VALUES('A',1)");
  const input=quotaCard(host.rows[0],clock.now(),0);
  if(mode!=='absent')input.windows[0].resetsAt=mode==='valid'?new Date(clock.now()+300*minute).toISOString():'invalid-date';
  const quota=readQuotaCard(input,host.rows[0],clock.now());
  host.eligibility=async()=>({...host.status,quota});
  let sends=0;host.warmup=async()=>{sends++;return true;};
  await warmNext(engine,engine.work.signal);

  expect(sends).toBe(mode==='valid'?1:0);
}));

test('W2 pre-send failure must not consume the weekly warmup',()=>lab(async({engine,db,clock,host,save})=>{
  save({warmFive:false,warmWeek:true});
  db.exec("INSERT INTO warmups(account_key,enabled) VALUES('A',1)");
  host.eligibility=async()=>({...host.status,quota:{five:{state:'ok',used:5},week:{state:'ok',used:0,resetAt:clock.now()+10080*minute},report:{readAt:clock.now()}}});
  let sends=0,fail=true;
  const adapter=new MagpieHost({key:async()=>{if(fail)throw Error('temporary_store_unavailable');return 'lab';},fetcher:async()=>{sends++;return Response.json({status:'completed'});}});
  host.warmup=adapter.warmup.bind(adapter);
  const check=()=>warmNext(engine,engine.work.signal);
  await check();fail=false;
  for(const interval of [minute,60*minute,24*60*minute]){clock.advance(interval);await check();}

  expect(sends).toBe(1);

}));


test('warmup after transport failure retains the claimed window',()=>lab(async({engine,db,clock,host,save})=>{
  save({warmFive:false,warmWeek:true});
  db.exec("INSERT INTO warmups(account_key,enabled) VALUES('A',1)");
  host.eligibility=async()=>({...host.status,quota:{five:{state:'ok',used:5},week:{state:'ok',used:0,resetAt:clock.now()+10080*minute},report:{readAt:clock.now()}}});
  let sends=0;
  const adapter=new MagpieHost({key:async()=>'lab',fetcher:async()=>{sends++;throw Error('timeout');}});
  host.warmup=adapter.warmup.bind(adapter);
  await warmNext(engine,engine.work.signal);
  clock.advance(minute);
  await warmNext(engine,engine.work.signal);
  expect(sends).toBe(1);
  expect(db.query('SELECT result FROM warmups').get().result).toBe('failed');
}));
