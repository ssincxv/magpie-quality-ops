import {test,expect} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {appState,saveSettings,selectAccounts} from '../src/db/catalog.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {userAction} from '../src/runtime/actions.mjs';
import {MagpieHost} from '../src/host/magpie.mjs';
import {readQuotaCard} from '../src/host/eligibility.mjs';
import {admitConversation} from '../src/http/admission.mjs';
import {warmNext} from '../src/runtime/warmup.mjs';
import {FakeClock,FakeHost} from './support/fakes.mjs';
import {ProbeMonitor} from '../src/runtime/monitor.mjs';
import {quotaEstimates} from '../src/host/quota-estimates.mjs';
import {recordTrials,trialReport} from '../src/db/quota-trials.mjs';

const minute=60000;

for(const mode of ['manual','paused','batch','login','limit','quality'])test('宿主拒绝关闭唯一在线账号后切换 '+mode,()=>lab(async({engine,db,host,clock,tick,submit,active,save})=>{
  await tick();await submit('B');clock.advance(2*minute);
  const write=host.setRouting.bind(host);
  host.writes=[];
  host.setRouting=async(key,on,guard,successor)=>{
    if(!guard() || successor && !active().includes(successor))throw Error('stale_intent');
    if(!on && active().length===1)throw Error('management_http_400');
    return write(key,on);
  };
  if(mode==='paused'){save({enabled:false});engine.configurationChanged();}
  if(mode==='manual' || mode==='paused')userAction(db,'B',true,db.query("SELECT intent_rev FROM accounts WHERE account_key='B'").get().intent_rev,crypto.randomUUID(),clock.now());
  if(mode==='batch')engine.submit({source:'batch',mode:'quality',accountKeys:['B'],requestId:crypto.randomUUID()});
  if(mode==='quality'){
    host.probeOnce=async row=>({outcome:row.accountKey==='A'?'fail':'pass'});
    await submit('A');
  }
  host.eligibility=async row=>({...host.status,...(row.accountKey!=='A'?{}:mode==='login'?{login:'required'}:mode==='limit'?{cooldown:'active'}:{})});
  for(let step=0;step<10;step++){await tick(1);clock.advance(1000);}
  expect(host.writes).toEqual([['B',true],['A',false]]);
  expect(active()).toEqual(['B']);
}));

for(const refuse of [false,true])test('暂停时撤销写后失效的手动目标 '+refuse,()=>lab(async({engine,db,host,clock,tick,submit,active,save})=>{
  await tick();await submit('B');save({enabled:false});engine.configurationChanged();
  const write=host.setRouting.bind(host);
  host.setRouting=async(key,on)=>{
    if(refuse && !on && active().length===1)throw Error('management_http_400');
    return write(key,on);
  };
  host.eligibility=async row=>row.accountKey==='B' && active().includes('B')?{...host.status,login:'required'}:host.status;
  userAction(db,'B',true,db.query("SELECT intent_rev FROM accounts WHERE account_key='B'").get().intent_rev,crypto.randomUUID(),clock.now());
  await tick(10);
  expect(active()).toEqual(['A']);
  expect(appState(db).paused).toBe(1);
}));

test('组合检测中途限流保留原有静置',()=>lab(async({host,clock,submit,db})=>{
  host.probeReply={outcome:'fail'};await submit('A');
  const rest=()=>db.query("SELECT rest_until FROM accounts WHERE account_key='A'").get().rest_until;
  const original=rest();expect(original).toBe(clock.now()+60*minute);
  clock.advance(minute);
  host.probeOnce=async()=>{host.status.cooldown='active';host.status.until=clock.now()+minute;return {outcome:'pass'};};
  await submit('A');expect(rest()).toBe(original);
},{singleAccount:false,candy:true,restEnabled:true}));

for(const age of [5500,60001])test('入口按额度有效期核对高用量快照 '+age,()=>lab(async({host,clock,tick,engine})=>{
  await tick();
  const readAt=clock.now();clock.advance(age);
  host.eligibility=async()=>({...host.status,quota:{five:{state:'ok',used:90},week:{state:'ok',used:2},report:{readAt}}});
  const signal=AbortSignal.timeout(300);
  if(age>minute)await expect(engine.single.waitForAccount('gpt-test',signal)).rejects.toThrow();
  else (await engine.single.waitForAccount('gpt-test',signal)).release();
  expect(signal.aborted).toBe(age>minute);
  expect(engine.single.leases.size).toBe(0);
}));

test('入口发现 96% 时继续使用原账号',()=>lab(async({engine,host,clock,tick,submit,send})=>{
  await tick();await submit('B');clock.advance(2*minute);
  let used=82;
  host.eligibility=async row=>({...host.status,quota:{five:{state:'ok',used:row.accountKey==='A'?used:10},week:{state:'ok',used:5},report:{readAt:clock.now()}}});
  await tick(5);
  expect(engine.single.standby('','A',clock.now())?.key).toBe('B');
  expect(new engine.single.constructor(engine).standby('','A',clock.now())?.key).toBe('B');
  clock.advance(1000);used=96;
  const calls=[];
  host.forwardConversation=async target=>{calls.push(target.accountKey);return Response.json({});};
  expect((await send()).status).toBe(200);expect(calls).toEqual(['A']);
}));

test('耗尽交接失败后优先尝试第三个账号',()=>lab(async({engine,db,host,clock,tick,submit,active})=>{
  await tick();await submit('B');
  host.rows.push({...host.rows[0],accountKey:'C',hostId:'C',pin:'codex/C',user:'C@example.test',label:'ChatGPT C',observedOn:false});
  const rows=await engine.reload();
  selectAccounts(db,appState(db).config_rev,['A','B','C'],rows,clock.now());
  await submit('C');clock.advance(2*minute);host.calls=[];
  const write=host.setRouting.bind(host);
  host.setRouting=async(key,on)=>{if(key==='B' && on)throw Error('management_http_400');return write(key,on);};
  let exhausted=false;
  host.eligibility=async row=>({...host.status,quota:{five:row.accountKey==='A'?{state:exhausted?'full':'ok',used:exhausted?100:96}:{state:'ok',used:10},week:{state:'ok'}}});
  clock.advance(2*minute);await tick(6);
  expect(active()).toEqual(['A']);expect(host.calls).toEqual([['B','probe']]);
  exhausted=true;clock.advance(minute);
  for(let step=0;step<10;step++){await tick(1);clock.advance(1000);}
  expect(active()).toEqual(['C']);expect(host.calls).toEqual([['B','probe'],['C','probe']]);
}));

test('暂停不撤销已排队的手测隔离',()=>lab(async({engine,db,host,save,tick,active})=>{
  host.probeReply={outcome:'fail'};
  engine.submit({source:'manual',mode:'quality',accountKey:'A',requestId:crypto.randomUUID()});
  engine.fillSlots();await Promise.all(engine.running);
  save({enabled:false});engine.configurationChanged();await tick();
  expect(active()).not.toContain('A');
  expect(db.query("SELECT action_status FROM history WHERE account_key='A'").get().action_status).toBe('confirmed');
},{singleAccount:false}));

for(const pause of [false,true])test('检测期间改设置保留手测历史 '+pause,()=>lab(async({db,engine,host,save})=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  host.probeOnce=async()=>{entered.resolve();return release.promise;};
  engine.submit({source:'manual',mode:'quality',accountKey:'A',requestId:crypto.randomUUID()});
  engine.fillSlots();await entered.promise;
  const revision=appState(db).policy_rev;
  save(pause?{enabled:false}:{htmlAuto:true,htmlPrompt:'HTML only'});
  if(pause || revision!==appState(db).policy_rev)engine.configurationChanged();
  release.resolve({outcome:'fail'});await Promise.all(engine.running);
  expect(db.query("SELECT category FROM history WHERE account_key='A'").all()).toEqual([{category:pause?'skip':'fail'}]);
},{singleAccount:false}));

test('短探针自动轮换独立于最近两百条记录',()=>lab(async({engine,host,clock})=>{
  const kinds=[];
  host.runPinned=async()=>({outcome:'completed',text:'21'});
  for(let step=0;step<=1616;step++){
    engine.monitor.tick();await engine.monitor.drain();
    const latest=engine.monitor.detail('A').samples[0];
    if(latest?.at===clock.now() && latest.kind!=='ciallo')kinds.push(latest.kind);
    clock.advance(minute);
  }
  expect(kinds.sort()).toEqual(['dog','instruction','json','logic','math']);
},{singleAccount:false,monitorEnabled:true,monitorSeconds:12120,cialloSeconds:60}));

test('耗尽交接写入丢失后主动回读并复用预检',()=>lab(async({engine,clock,host,submit,tick,active})=>{
  await tick();await submit('B');host.calls.length=0;
  const write=host.setRouting.bind(host);
  let failed=false;
  host.setRouting=async(key,on,...args)=>{
    if(key==='B' && on && !failed){failed=true;throw Error('transport_lost');}
    return write(key,on,...args);
  };
  let exhausted=false;
  host.eligibility=async row=>({...host.status,quota:{five:row.accountKey==='A'?{state:exhausted?'full':'ok',used:exhausted?100:96}:{state:'ok',used:12},week:{state:'ok',used:12}}});
  clock.advance(2*minute);await tick(6);
  expect(active()).toEqual(['A']);expect(host.calls).toEqual([['B','probe']]);
  exhausted=true;clock.advance(minute);
  for(let step=0;step<12;step++){
    await tick(1);expect(active().length).toBeGreaterThan(0);clock.advance(1000);
  }
  expect(failed).toBe(true);expect(active()).toEqual(['B']);
  expect(host.calls).toEqual([['B','probe']]);
}));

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

for(const mode of ['fresh','cached','down'])test('路由事件驱动额度交接 '+mode,()=>lab(async({engine,tick,clock,host,active,submit})=>{
  await tick();await submit('B');clock.advance(2*minute);
  const initial=clock.now(),calls=[];
  const adapter=new MagpieHost({now:clock.now,key:async()=>'lab',fetcher:async(url,options)=>{
    const path=new URL(url).pathname;
    if(path.endsWith('/providers'))return Response.json({providers:[{id:'codex',off:false,account:{agent:'codex',logins:host.rows.map(row=>({agent:'codex',user:row.user}))}}]});
    calls.push([clock.now()-initial,options.method]);
    if(mode==='down' && clock.now()!==initial)return new Response(null,{status:503});
    return Response.json({data:[quotaCard(host.rows[0],mode==='cached'?initial:clock.now(),clock.now()===initial?90:100)]});
  }});
  host.eligibility=async(account,...args)=>account.accountKey==='A'?adapter.eligibility(account,...args):structuredClone(host.status);
  host.quotaSnapshot=adapter.quotaSnapshot.bind(adapter);
  await tick();expect(active()).toEqual(['A']);calls.length=0;
  for(let index=1;index<=11;index++){clock.advance(5000);await tick(3);}
  expect(calls).toEqual([]);
  await engine.routeSignal(false);
  expect(calls).toEqual([[55000,'GET']]);
  await tick(3);
  expect(active()).toEqual(mode==='down'?['A']:['B']);
}));

test('原生路由流分片、心跳、续传、冲突及重启后重新核对',async()=>{
  const stop=new AbortController(),requests=[],signals=[];
  const newline=String.fromCharCode(10);
  const packet=(cursor,kind,route)=>['event: route','data: '+JSON.stringify({cursor,kind,route}),'',''].join(newline);
  let snapshots=0;
  const host=new MagpieHost({fetcher:async(url,options)=>{
    if(url.endsWith('/snapshot'))return Response.json({cursor:'epoch:'+ ++snapshots});
    requests.push(new URL(url).searchParams.get('after'));
    if(requests.length===2)return new Response(null,{status:409});
    const data=requests.length===1?[
      packet('a','first_content',{provider:'other'}),packet('b','first_content',{provider:'codex'}),
      ['event: heartbeat','data: {}','',''].join(newline),packet('c','request_finished',{attempt:0,status:404}),
    ]:requests.length===3?['event: reset'+newline]:[packet('d','attempt_finished',{provider:'codex',status:429})];
    return new Response(new ReadableStream({start(controller){
      for(const frame of data)for(const part of [frame.slice(0,16),frame.slice(16)])controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    }}),{headers:{'content-type':'text/event-stream'}});
  }});
  await host.watchRoutes(AbortSignal.any([stop.signal,AbortSignal.timeout(3000)]),urgent=>{
    signals.push(urgent);
    if(requests.length===4)stop.abort();
  });
  expect(requests).toEqual(['epoch:1','c','epoch:2','epoch:3']);
  expect(signals).toEqual([true,false,true,true,true,true]);
});

test('路由复核期间并发通知只补读一次且保留紧急级别',()=>lab(async({engine,tick,host,clock,submit,active})=>{
  await tick();await submit('B');host.writes=[];
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),levels=[];
  host.quotaSnapshot=async(rows,{urgent})=>{
    levels.push(urgent);
    entered.resolve();
    await release.promise;
    const account=host.rows[0];
    return new Map([['A',{quota:readQuotaCard(quotaCard(account,clock.now(),urgent?100:10),account,clock.now())}]]);
  };
  const start=engine.routeSignal(false);
  await entered.promise;
  for(let index=0;index<100;index++)engine.routeSignal(index===5);
  release.resolve();await start;
  while(engine.ticking)await Bun.sleep(1);
  await tick(6);
  expect(levels).toEqual([false,true]);
  expect(active()).toEqual(['B']);
  expect(host.writes).toEqual([['B',true],['A',false]]);
}));

for(const reason of ['quota','rate','absent'])test('原生拒绝只按宿主账号归因 '+reason,()=>lab(async({engine,tick,host,clock,submit})=>{
  await tick();await submit('B');host.writes=[];
  const account=host.rows[0];
  const adapter=new MagpieHost({now:clock.now,key:async()=>'lab',fetcher:async url=>{
    if(url.endsWith('/providers'))return Response.json({providers:[{id:'codex',off:false,account:{agent:'codex',logins:[{agent:'codex',user:account.user}]},
      accountRests:reason==='absent'?{}:{[account.user.toLowerCase()]:[{status:429,why:reason,until:new Date(clock.now()+minute).toISOString()}]}}]});
    return Response.json({data:[quotaCard(account,clock.now(),30)]});
  }});
  host.quotaSnapshot=adapter.quotaSnapshot.bind(adapter);
  await engine.routeSignal(true);
  expect(engine.single.recentlyRejected('A')).toBe(reason==='quota');
  expect(engine.single.recentlyRejected('B')).toBe(false);
  if(reason==='absent')expect(host.writes).toEqual([]);
}));

test('回拨后对照报告排除未来周期',()=>lab(async({db,clock})=>{
  const start=clock.now();
  for(const used of [0,50,100]){
    recordTrials(db,[{key:'A',kind:'five',resetAt:start+300*minute,readAt:clock.now(),used,complete:true,tokens:used,input:used,output:0,cacheRead:0,cacheWrite:0,usd:used}],clock.now());
    clock.advance(minute);
  }
  expect(trialReport(db,clock.now()).windows.five.cycles).toEqual({complete:1});
  expect(trialReport(db,start-1).windows.five.cycles).toEqual({});
}));

test('时钟回拨后保留两个时间线的有效深测',()=>lab(async({engine,host,clock})=>{
  const run=async()=>{engine.monitor.start('A','deep');await engine.monitor.drain();return engine.monitor.detail('A').deep;};
  host.textReply={outcome:'completed',text:'null'};
  const original=await run();clock.advance(120*minute);
  const future=await run();clock.advance(-60*minute);
  host.runPinned=async()=>({outcome:'limit'});
  for(let attempt=0;attempt<20;attempt++)expect(await run()).toEqual(original);
  clock.advance(60*minute);expect(engine.monitor.detail('A').deep).toEqual(future);
},{singleAccount:false}));

test('调度器忙碌时并发满载仍按时退出',()=>lab(async({engine,host,clock,tick})=>{
  await tick();
  host.accountConcurrency=async()=>{clock.advance(2*minute);return new Map([['A',{used:1,limit:1}]]);};
  engine.ticking=true;
  try{await expect(engine.single.acquire('gpt-test',AbortSignal.timeout(1000))).rejects.toThrow('single_not_ready');}
  finally{engine.ticking=false;}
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
