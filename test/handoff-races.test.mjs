import {test,expect} from "bun:test"
import {mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {openStore} from '../src/db/open.mjs'
import {appState,getSettings,getAccount,saveSettings,syncAccounts,syncProviderRules} from '../src/db/catalog.mjs'
import {Engine} from '../src/runtime/engine.mjs'
import {userAction} from '../src/runtime/actions.mjs'
import {admitConversation} from '../src/http/admission.mjs'
import {FakeHost,FakeClock} from './support/fakes.mjs'
import assert from 'node:assert/strict'
import {MagpieHost} from '../src/host/magpie.mjs'

import {changeGroup,listGroups} from '../src/db/groups.mjs'
import {readProgress} from '../src/db/progress.mjs'
import {onRequest as middleware,onAccount} from '../src/host/reserve-middleware.mjs'
import * as gateway from '../src/host/reserve-middleware.mjs'
import {probeTickets} from '../src/host/ticket-probe.mjs'

test('目录同步不产生空提交，另一连接修改的标签和启停状态会重新协调',()=>{
  const directory=mkdtempSync(join(tmpdir(),'catalog-sync-'));
  const file=join(directory,'fixture.sqlite');
  const db=openStore(file),other=openStore(file);
  try{
    const rows=new FakeHost().rows;
    rows[1].observedOn=false;
    const sync=()=>syncAccounts(db,rows,'lab',new Set(),1000);
    const version=()=>other.query('PRAGMA data_version').get().data_version;
    sync();
    const before=version();
    sync();
    expect(version()).toBe(before);
    other.exec("UPDATE accounts SET label='external',observed_on=1 WHERE account_key='B'");
    sync();
    expect(getAccount(other,'B')).toMatchObject({label:rows[1].label,observed_on:0,manual:'manual_off'});
    expect(version()).not.toBe(before);
  }finally{
    other.close();db.close();
    rmSync(directory,{recursive:true,force:true});
  }
});

test('目录重排零写入，缺失、重复、套餐变化和路由保护逐项处理',()=>{
  const db=openStore(':memory:');
  try{
    const [first,second]=new FakeHost().rows;
    const sync=(rows,protectedKeys=[])=>syncAccounts(db,rows,'lab',new Set(protectedKeys),1000);
    const writes=()=>db.query('SELECT total_changes() AS total').get().total;
    sync([first,second]);
    db.exec("UPDATE gateway_refs SET ref='known'");
    const before=writes();
    expect(sync([second,first])).toEqual([second,first]);
    expect(writes()).toBe(before);
    expect(sync([{...first,observedOn:false,plan:'new'}],['A'])[0].observedOn).toBe(true);
    expect(getAccount(db,'B').present).toBe(0);
    expect(db.query('SELECT plan,ref FROM gateway_refs WHERE account_key=?').get('A')).toEqual({plan:'new',ref:null});
    sync([first,{...first,label:'last',observedOn:false},second]);
    expect(getAccount(db,'A')).toMatchObject({label:'last',manual:'manual_off',observed_on:0});
    expect(getAccount(db,'B').present).toBe(1);
    db.exec("DELETE FROM gateway_refs WHERE account_key='B'");
    sync([second]);
    expect(db.query('SELECT plan FROM gateway_refs WHERE account_key=?').get('B')).toEqual({plan:null});
  }finally{db.close()}
});
import {onRequest as request} from '../src/host/reserve-hooks.mjs'
export async function lab(run,settings={},count=2){
 const priorDir=process.env.QUALITY_OPS_DATA_DIR
 const directory=mkdtempSync(join(tmpdir(),'handoff-'))
 process.env.QUALITY_OPS_DATA_DIR=directory
 const db=openStore(join(process.env.QUALITY_OPS_DATA_DIR,'quality.sqlite')),host=new FakeHost(),clock=new FakeClock()
 host.rows=host.rows.slice(0,count)
 const start=()=>new Engine(db,host,{now:clock.now,syncProviderPool:syncProviderRules})
 let engine=start()
 const save=patch=>{
  const previous=appState(db),before=getSettings(db)
  const result=saveSettings(db,previous.config_rev,patch,clock.now())
  if(previous.policy_rev!==appState(db).policy_rev || before.enabled!==result.settings.enabled)engine.configurationChanged()
  else engine.cancelStaleJobs()
 }
 const drain=async()=>{while(engine.running.size)await Promise.all(engine.running)}
 const tick=async(times=1)=>{for(let step=0;step<times;step++){await engine.tick();await drain()}}
 const restart=async()=>{await engine.stop();engine=start();await engine.reload();return engine}
 const active=()=>host.rows.filter(row=>row.observedOn).map(row=>row.accountKey)
 const manual=(accountKey,mode='probe')=>engine.submit({source:'manual',accountKey,mode,requestId:crypto.randomUUID()}).jobIds[0]
 const batch=accountKeys=>engine.submit({source:'batch',accountKeys,mode:'quality',requestId:crypto.randomUUID()}).jobIds
 const toggle=(key,on)=>userAction(db,key,on,getAccount(db,key).intent_rev,crypto.randomUUID(),clock.now())
 const send=(signal=AbortSignal.timeout(1600),retryWaitMs=1200)=>admitConversation({engine,db,host,credentials:{key:async()=> 'lab'},retryWaitMs},new Request('http://localhost/v1/responses',{signal,method:'POST',headers:{authorization:'Bearer lab','x-magpie-session':'lab-thread'},body:JSON.stringify({model:'gpt-test',input:'lab'})}))
 try{
  await engine.reload()
  save({singleAccount:true,model:'gpt-test',effort:'medium',probe:true,candy:false,htmlAuto:false,...settings})
  await run({db,engine,clock,host,tick,drain,restart,save,active,manual,batch,toggle,send})
 }finally{
  await engine.stop();db.close()
  if(priorDir===undefined)delete process.env.QUALITY_OPS_DATA_DIR
  else process.env.QUALITY_OPS_DATA_DIR=priorDir
  rmSync(directory,{recursive:true,force:true})
 }
}
for(const prior of ['pass','transport_error'])for(const stage of ['preflight','after-stop','after-write'])test('切换恢复 '+prior+stage,()=>lab(async({host,clock,db,tick,manual,active,toggle,engine,drain,send})=>{
 await tick(5);manual('B');await tick(3)
 host.probeReply=prior==='pass'?{outcome:'pass'}:{outcome:'unknown',code:'transport_error'}
 manual('A');engine.fillSlots();await drain();await tick(2)
 const status=()=>db.query("SELECT quality,phase,observed_on,(next_quality-?)/1000 AS nextSec FROM accounts JOIN rules USING(account_key) JOIN quality_cycles USING(account_key) WHERE account_key='A'").get(clock.now())
 const initial=status();assert.equal(initial.quality,'healthy');assert.deepEqual(active(),['A'])
 host.forwardConversation=async target=>Response.json({account:target.accountKey})
 const before=await send();assert.equal((await before.json()).account,'A')
 host.probeReply={outcome:'pass'};host.writes=[];host.calls=[]
 const write=host.setRouting.bind(host)
 let invalid=stage==='preflight'
 host.setRouting=async(key,on,guard)=>{
  if(!guard())throw Error('stale_intent')
  const actual=await write(key,on)
  if(stage==='after-stop' && key==='A' && !on || stage==='after-write' && key==='B' && on)invalid=true
  return actual
 }
 host.eligibility=async account=>invalid && account.accountKey==='B'?{...host.status,login:'required'}:host.status
 toggle('B',true)
 for(let step=0;step<10;step++){await tick();clock.advance(1000)}
 const reply=await send(AbortSignal.timeout(550));const body=await reply.json()
 expect(active()).toEqual(['A']);expect(reply.status).toBe(200);expect(body.account).toBe('A')
}),10000)
for(const singleAccount of [false,true])for(const separate of [false,true])test('手动启用 Key '+String(singleAccount)+separate,()=>lab(async({host,engine,db,clock,tick,toggle,active})=>{
 await tick(5);assert.deepEqual(active(),['A'])
 const record={provider:'codex',kind:'key',id:'synthetic',pin:'codex/synthetic',on:false},paths=[]
 const adapter=new MagpieHost({address:'localhost',instance:'lab',now:clock.now,key:async()=> 'lab',fetcher:async url=>{
  const path=new URL(url).pathname;paths.push(path)
  if(path==='/v1/magpie/accounts')return Response.json({data:[record]})
  if(path==='/v1/magpie/admin/providers')return Response.json({providers:[{id:'codex',off:false,account:{agent:'codex'},keyList:[{id:record.id}]}]})
  if(path==='/v1/magpie/admin/keys/on'){record.on=true;return Response.json({ok:true})}
  return Response.json({data:[]})
 }})
 const [key]=await adapter.listAccounts();host.rows.push(key);await engine.reload()
 const originalCheck=host.eligibility.bind(host),originalWrite=host.setRouting.bind(host)
 host.eligibility=(account,...args)=>account.kind==='key'?adapter.eligibility(account,...args):originalCheck(account,...args)
 host.setRouting=async(id,...args)=>{
  if(id!==key.accountKey)return originalWrite(id,...args)
  const readback=await adapter.setRouting(id,...args);key.observedOn=readback.observedOn;return readback
 }
 if(separate){
  const change=command=>changeGroup(db,{...command,expectedRev:appState(db).config_rev},getSettings(db),clock.now())
  change({action:'create',name:'Other'});change({action:'assign',id:listGroups(db)[0].id,accountKeys:[key.accountKey]})
 }
 const action=toggle(key.accountKey,true);await tick(4)
 expect(record.on).toBe(true);expect(active()).toContain('A');expect(paths).toContain('/v1/magpie/admin/keys/on')
},{singleAccount},1),10000)
for(const earlier of [null,'A','B','running-B'])test('批测队首 '+String(earlier),()=>lab(async({tick,manual,batch,host,db,active,engine})=>{
 await tick(6);assert.deepEqual(active(),['A']);host.calls=[];host.writes=[]
 const started=Promise.withResolvers(),finish=Promise.withResolvers()
 if(earlier==='running-B'){
  const probe=host.probeOnce.bind(host)
  host.probeOnce=async account=>{started.resolve();await finish.promise;return probe(account)}
  manual('B');engine.fillSlots();await started.promise
 }else if(earlier)manual(earlier)
 const ids=batch(['B','A'])
 const ordered=()=>ids.map(id=>db.query('SELECT account_key,state FROM jobs WHERE job_id=?').get(id))
 const original=ordered();engine.fillSlots();finish.resolve();await tick(7)
 expect(original.map(row=>row.account_key)).toEqual(['A','B']);expect(active()).toEqual(['A']);expect(host.calls).toContainEqual(['A','probe'])
}),10000)
for(const disabled of [false,true])test('停用候补 '+String(disabled),()=>lab(async({tick,batch,toggle,host,active,db,engine})=>{
 await tick(5);if(disabled){toggle('B',false);await tick(2)}
 host.calls=[];host.writes=[];batch(['B']);const trace=[]
 for(let step=0;step<7;step++){await tick();trace.push([engine.single.current(''),active()])}
 if(disabled)expect(host.writes).toEqual([]);expect(active()).toEqual([disabled?'A':'B'])
}),10000)
for(const outcome of ['pass','fail','limit'])test('手测进度 '+outcome,()=>lab(async({engine,clock,host,db,drain})=>{
 const entered=Promise.withResolvers(),finish=Promise.withResolvers()
 host.probeOnce=async account=>{host.calls.push([account.accountKey,'probe']);entered.resolve();return finish.promise}
 clock.advance(31*60000);engine.schedule(clock.now());engine.fillSlots();await entered.promise
 const id=engine.submit({source:'manual',mode:'candy',accountKey:'A',requestId:'manual-candy'}).jobIds[0]
 finish.resolve({outcome});await drain()
 expect(readProgress(db,null,'manual-candy').skip).toBe(outcome==='pass'?0:1)
},{singleAccount:false,candy:true},1),10000)
const refs={A:'a'.repeat(32),B:'b'.repeat(32)}
const subscription=ref=>({ref,provider:'codex',name:'Codex',kind:'codex',model:'gpt-test'})
async function native(candidates=refs){
 const body={model:'codex/gpt-test'},ctx={state:{},options:{gatewayTimeoutMs:700}}
 const result=await request(body,ctx)
 expect(middleware(result??body,ctx)??body).toEqual(body)
 expect(onAccount({provider:'claude',ref:refs.A},ctx)).toBeUndefined()
 return Object.keys(candidates).filter(key=>!onAccount(subscription(candidates[key]),ctx)?.skip)
}
function pinnedHost(db,accounts=refs){
 return new MagpieHost({detectionStore:db,fetcher:async(url,options)=>{
  const key=decodeURIComponent(options.headers.get('x-magpie-account')).slice(6)
  const session=options.headers.get('x-magpie-session'),body=JSON.parse(options.body)
  const marked=await request(body,{session})
  const ctx={state:{},account:subscription(accounts[key]),status:200}
  expect(middleware(marked??body,ctx)??body).toEqual(body)
  expect(onAccount(ctx.account,ctx)).toBeUndefined()
  const response={status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'21'}]}]}
  return Response.json(gateway.onResponse(response,ctx)??response,{headers:{'x-codex-turn-state':'same'}})
 }})
}
test('匿名引用缺失、套餐更改、重启和伪造请求不会错放隔离账号',()=>lab(async({db,host,restart,clock})=>{
 const pinned=pinnedHost(db),[first,second]=host.rows
 const settings={model:'gpt-test',effort:'medium'}
 db.query("INSERT INTO holds VALUES ('A','quality',NULL,?)").run(clock.now())
 expect(await native()).toEqual([])
 expect(await pinned.warmup(second,settings.model)).toBe(true)
 expect(await native()).toEqual(['B'])
 expect((await pinned.runPinned(first,settings,'test','')).text).toBe('21')
 expect(await native()).toEqual(['B'])
 await restart()
 expect(await native()).toEqual(['B'])
 first.plan='premium'
 await host.listAccounts().then(rows=>syncAccounts(db,rows,'lab'))
 const changed={...refs,A:'c'.repeat(32)}
 expect(await native(changed)).toEqual(['B'])
 expect((await pinnedHost(db,changed).probeOnce(first,settings)).outcome).toBe('pass')
 expect(await native(changed)).toEqual(['B'])
 const body={model:'codex/gpt-test',stream:false,magpie_quality_probe:'a'.repeat(64),magpie_quality_excluded:[],magpie_quality_allowed:[changed.A]}
 const ctx={state:{},account:subscription(changed.A),status:200}
 const marked=await request(body,{session:'unregistered'})
 expect(middleware(marked??body,ctx)).toEqual({model:'codex/gpt-test',stream:false})
 expect(onAccount(ctx.account,ctx)).toEqual({skip:true})
 expect(gateway.onResponse({status:'completed'},ctx)).toBeUndefined()
 db.exec('DELETE FROM holds')
 expect(await native(changed)).toEqual(['A','B'])
}))
for(const grouped of [false,true])for(const [code,answer] of [['same_ticket',null],['new_ticket','18'],['probe_no_second_ticket','18'],['new_ticket','21'],['probe_no_second_ticket','21']])test('原生隔离 '+String(grouped)+code+answer,()=>lab(async({tick,engine,db,host,clock,manual,send,active,drain})=>{
 if(grouped){
  const change=command=>changeGroup(db,{...command,expectedRev:appState(db).config_rev},getSettings(db),clock.now())
  change({action:'create',name:'second'});change({action:'assign',id:listGroups(db)[0].id,accountKeys:['B']})
 }
 await tick(6);assert.deepEqual(active(),grouped?['A','B']:['A'])
 const pinned=pinnedHost(db)
 for(const account of host.rows)expect((await pinned.probeOnce(account,{model:'gpt-test',effort:'medium'})).outcome).toBe('pass')
 const write=host.setRouting.bind(host)
 host.setRouting=async(key,on)=>{if(key==='A'&&!on)throw Error('management_http_403');return write(key,on)}
 let requests=0
 host.request=async(path,options)=>{
  assert(options.guard());options.onSend();requests++
  const ticket=requests===1 || code==='same_ticket'?'first':code==='new_ticket'?'second':null
  return Response.json({status:'completed',output:[]},{headers:ticket?{'x-codex-turn-state':ticket}:{}})
 }
 host.probeOnce=(...args)=>probeTickets(host,...args)
 host.calls=[];host.textReply={outcome:'completed',text:answer}
 const job=manual('A');engine.fillSlots();await drain()
 const passed=answer!=='18'
 assert.equal(requests,2)
 expect(host.calls).toEqual(answer?[['A','candy']]:[])
 const record=db.query('SELECT category,evidence_json FROM history WHERE run_id=?').get(job)
 expect(record.category).toBe(passed?'pass':'fail')
 expect(JSON.parse(record.evidence_json)[0]).toMatchObject({code,outcome:answer?'unknown':'pass'})
 const beforeDispatch=await native()
 await tick(5)
 const selected=await native()
 const calls=[];host.forwardConversation=async target=>{calls.push(target.accountKey);return Response.json({})}
 const reply=await send(AbortSignal.timeout(350));await reply.text()
 if(!passed)expect(calls).not.toContain('A')
 else if(!grouped)expect(calls).toEqual(['A'])
 expect(beforeDispatch.includes('A')).toBe(passed);expect(selected.includes('A')).toBe(passed);if(grouped)expect(selected).toContain('B')
},{},grouped?2:1),10000)
for(const reboot of [false,true])test('额度拒绝 '+String(reboot),()=>lab(async({tick,host,send,restart,db,clock})=>{
 host.status.quota.report={readAt:clock.now()}
 await tick(5);const calls=[]
 host.forwardConversation=async target=>{calls.push(target.accountKey);return Response.json({error:{code:'usage_limit_reached'}},{status:429})}
 const first=await send();await first.text();clock.advance(1000)
 if(reboot)await restart();await tick(3)
 const second=await send();await second.text()
 expect(calls).toEqual(['A']);expect(second.status).toBe(503)
},{},1),10000)
