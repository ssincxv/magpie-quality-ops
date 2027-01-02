import {test,expect} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {appState,saveSettings} from '../src/db/catalog.mjs';
import {FakeHost,FakeClock} from './support/fakes.mjs';
import {apiHandler} from '../src/http/routes.mjs';
import {sessions} from '../src/http/session.mjs';
import {readQuotaCard} from '../src/host/eligibility.mjs';
import {MagpieHost} from '../src/host/magpie.mjs';
import {warmNext} from '../src/runtime/warmup.mjs';
import {reconcileDue} from '../src/runtime/reconcile.mjs';
import {selectAccounts} from '../src/db/catalog.mjs';
import {trialReport} from '../src/db/quota-trials.mjs';

const iso=value=>new Date(value).toISOString();
const hour=3600000;
const raw=(account,time,used=0,count=1,start=time)=>({provider:'codex',user:account.user,readAt:iso(time),plan:'plus',resets:{count,until:iso(time+24*hour)},windows:[{name:'5 hours',used,resetsAt:iso(start+5*hour)},{name:'7 days',used:3,resetsAt:iso(start+168*hour)}]});
const quota=(account,time,used,count,start)=>readQuotaCard(raw(account,time,used,count,start),account,time);
async function run(test){
  const db=openStore(':memory:'),clock=new FakeClock(),host=new FakeHost();
  const engine=new Engine(db,host,{now:clock.now});
  const app={engine,host,db,now:clock.now,sessions:sessions(clock.now,async()=>{}),credentials:{key:async()=>'lab'}};
  const route=apiHandler(app,3468),session=app.sessions.issue().token;
  const api=async(path,body)=>{
    const url=new URL('/api/'+path,'http://localhost:3468');
    const reply=await route(new Request(url,{method:path.endsWith('/warmup')?'PUT':body?'POST':'GET',headers:{'content-type':'application/json','x-quality-session':session},body:body?JSON.stringify({requestId:crypto.randomUUID(),...body}):undefined}),url);
    return [reply.status,await reply.json()];
  };
  const save=patch=>saveSettings(db,appState(db).config_rev,patch,clock.now());
  try{
    const rows=await engine.reload();
    save({model:'gpt-test',effort:'medium',warmFive:true,warmWeek:false,htmlAuto:false});
    await test({db,clock,engine,host,api,save,rows,account:rows[0]});
  }finally{await engine.stop();db.close();}
}

for(const event of ['clear','stop','full','cooldown','login','providerOff','busy','expired','hold'])test('预热发送前复核 '+event,()=>run(async({engine,host,db,clock,api,account,save,rows})=>{
  save({quotaProtection:true});
  selectAccounts(db,appState(db).config_rev,['A'],rows,clock.now());
  await api('accounts/A/warmup',{enabled:true});
  let snapshot={...host.status,quota:quota(account,clock.now(),0)};
  const started=Promise.withResolvers(),proceed=Promise.withResolvers();
  const calls=[];
  const adapter=new MagpieHost({detectionStore:db,now:clock.now,key:async()=>{started.resolve();await proceed.promise;return 'test';},fetcher:async(url,options)=>{
    calls.push([new URL(url).pathname,JSON.parse(options.body).model]);return Response.json({status:'completed'});
  }});
  host.eligibility=async()=>snapshot;
  host.warmup=adapter.warmup.bind(adapter);
  const task=warmNext(engine,engine.work.signal);
  await Promise.race([started.promise,task.then(()=>{throw Error('not started');})]);
  clock.advance(event==='expired'?61000:1000);
  if(event==='stop')await api('accounts/A/warmup',{enabled:false});
  if(event==='hold')db.query("INSERT INTO holds VALUES('A','limit',NULL,?)").run(clock.now());
  if(!['expired','stop','hold'].includes(event)){
    snapshot={...host.status,quota:quota(account,clock.now(),event==='full'?100:event==='busy'?60:0),
      cooldown:event==='cooldown'?'active':'clear',login:event==='login'?'required':'ok',providerOn:event!=='providerOff'};
    await reconcileDue(engine,clock.now());
  }
  proceed.resolve();await task;
  expect(calls.length).toBe(event==='clear'?1:0);
  if(event!=='clear')expect(db.query('SELECT sent_at FROM warmups').get().sent_at).toBeNull();
}));
const bind=(host,db,clock,read)=>{
  const gateway=new MagpieHost({now:clock.now,detectionStore:db});
  gateway.json=read;
  host.sampleQuota=gateway.sampleQuota;
  host.quotaEstimates=gateway.quotaEstimates;
};
const ledger=(account,time,used)=>({offset:0,total:used?1:0,rows:used?[{provider:'codex',providerAccount:account.user,status:200,t:iso(time),priced:true,cost:used,in:used*20,out:used*10}]:[]});
for(const late of [false,true])test('重置与首次账本返回交错 late='+late,()=>run(async({engine,db,host,clock,api,account})=>{
  const start=clock.now(),deferred=Promise.withResolvers();let uses=0;
  bind(host,db,clock,()=>deferred.promise);
  host.quotaSnapshot=async()=>new Map([['A',{quota:quota(account,start,10,1,start-10000)}]]);
  host.useReset=async()=>{uses++;return {code:'reset'};};
  host.refreshQuotaForDisplay=async()=>{clock.advance(1);return {quota:quota(account,clock.now(),0,0)};};
  const settle=async()=>{
    deferred.resolve(ledger(account,start,10));
    for(let attempt=0;attempt<100;attempt++){
      if(db.query('SELECT 1 FROM quota_trials').get())return;
      await Bun.sleep(5);
    }
    throw Error('ledger sample missing');
  };
  await engine.reload();
  if(!late)await settle();
  clock.advance(1000);
  const response=await api('accounts/A/reset',{confirmed:true});
  if(late)await settle();
  const result=()=>trialReport(db,clock.now()).windows.five.cycles;
  const immediate=result();clock.advance(6*hour);
  expect(response).toEqual([200,{code:'reset',refreshed:true}]);
  expect(uses).toBe(1);
  expect(immediate).toEqual({reset:1});
  expect(result()).toEqual(immediate);
}));
