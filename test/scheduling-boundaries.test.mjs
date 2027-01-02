import {test,expect} from 'bun:test';
import {openStore} from '../src/db/open.mjs'
import {Engine} from '../src/runtime/engine.mjs'
import {appState,getAccount,saveSettings,selectAccounts} from '../src/db/catalog.mjs'
import {userAction} from '../src/runtime/actions.mjs'
import {FakeClock,FakeHost} from './support/fakes.mjs'
import {admitConversation} from '../src/http/admission.mjs'
import {MagpieHost} from '../src/host/magpie.mjs'
const hours={accountHoursEnabled:true,timeZone:'UTC',accountHoursStart:'23:00',accountHoursEnd:'00:01'}
function scenario(name,settings,run,keys=['A','B']){
  test(name,async()=>{
  const db=openStore(':memory:'),host=new FakeHost(),clock=new FakeClock()
  host.rows=keys.map(key=>({...host.rows[0],accountKey:key,hostId:key,label:key,user:key+'@example.test',pin:'codex/'+key}))
  const engine=new Engine(db,host,{now:clock.now,render:async()=>null})
  const rev=()=>appState(db).config_rev
  const save=patch=>{const before=appState(db);saveSettings(db,rev(),patch,clock.now());if(before.policy_rev!==appState(db).policy_rev||before.paused!==appState(db).paused)engine.configurationChanged()}
  const drain=async()=>{while(engine.running.size)await Promise.all(engine.running);await engine.monitor.drain()}
  const tick=async(count=1)=>{for(let step=0;step<count;step++){await engine.tick();await drain()}}
  const active=()=>host.rows.filter(row=>row.observedOn).map(row=>row.accountKey).join('')||'-'
  const row=key=>getAccount(db,key)
  const route=(key,enabled)=>userAction(db,key,enabled,row(key).intent_rev,crypto.randomUUID(),clock.now()).actionId
  const submit=(accountKey,mode='probe')=>engine.submit({source:'manual',mode,accountKey,requestId:crypto.randomUUID()}).jobIds[0]
  const send=(signal=AbortSignal.timeout(1800))=>admitConversation({engine,db,host,credentials:{key:async()=>'lab'}},new Request('http://localhost/v1/responses',{method:'POST',headers:{authorization:'Bearer lab','x-magpie-session':'fixture'},body:JSON.stringify({model:'gpt-test'}),signal}))
  try{
  const rows=await engine.reload()
  save({singleAccount:true,probe:true,candy:false,htmlAuto:false,model:'gpt-test',effort:'medium',qualityMinutes:30,...settings})
  selectAccounts(db,rev(),keys,rows,clock.now())
  await run({engine,db,clock,host,save,drain,tick,active,row,route,submit,send})
  }finally{await engine.stop();db.close()}
  })
}
scenario('原账号满额后候补不可用也不向原账号转发',{},async({clock,host,tick,submit,send})=>{
  await tick(5);submit('B');await tick(3)
  let used=80
  host.eligibility=async row=>{
   const status=structuredClone(host.status)
   status.quota.report={readAt:clock.now()}
   status.quota.five={state:used===100?'full':'ok',used:row.accountKey==='A'?used:1}
   return status
  }
  clock.advance(60000);await tick(6)
  used=100;clock.advance(60000)
  const forwarded=[]
  host.forwardConversation=async row=>{forwarded.push(row.accountKey);return new Response('ok')}
  const reply=await send()
  expect(reply.status).toBe(503)
  expect(forwarded).toEqual([])
})

for(const mode of ['normal','login','unknown','offline','refused','94-unknown'])scenario('admission-'+mode,{},async({engine,clock,host,tick,submit,send})=>{
  await tick(5);submit('B');await tick(3);host.writes=[]
  let used=80,checks=0,sending=false;const forwarded=[]
  const write=host.setRouting.bind(host)
  host.setRouting=async(key,on,...args)=>{if(mode==='refused' && key==='B' && on)throw Error('management_http_403');return write(key,on,...args)}
  host.eligibility=async row=>{
  if(sending && row.accountKey==='A' && !engine.ticking){checks++;clock.advance(15000)}
  const status=structuredClone(host.status);status.quota.report={readAt:clock.now()};status.quota.five.used=row.accountKey==='A'?used:1
  if(used>80 && row.accountKey==='B'){
  if(mode==='offline')throw Error('quota_unavailable')
  if(mode.endsWith('unknown'))status.quota.week.state='unknown'
  if(mode==='login')status.login='required'
  }
  return status
  }
  host.forwardConversation=async row=>{forwarded.push(row.accountKey);return new Response('ok')}
  clock.advance(60000);await tick(6)
  const prepared=engine.single.standby('','A',clock.now())?.key;used=mode==='94-unknown'?94:95;clock.advance(60000);sending=true
  const reply=await send(AbortSignal.timeout(3000))
  await reply.text();sending=false;await tick(2)
  expect(checks).toBeLessThan(5)
  expect(prepared).toBe('B')
  expect(reply.status).toBe(200)
  expect(forwarded).toEqual(['A'])
  expect(host.writes).toEqual([])
  expect(engine.single.leases.size).toBe(0)
})

for(const mode of ['normal','groupOff','overlap','lost'])scenario('switch-'+mode,{},async({engine,clock,host,save,tick,active,route,submit,row})=>{
  await tick(5); submit('B');await tick(4);save({enabled:false,...(mode==='groupOff'?{ungroupedEnabled:false}:{})})
  expect(active()).toBe('A');expect(row('A').quality).toBe('healthy');host.writes=[]
  const write=host.setRouting.bind(host)
  host.setRouting=async(key,on,guard)=>{
  if(!guard())throw Error('stale_intent')
  if(on && key!=='A'){
  if(mode==='overlap' && key==='B')route('C',true)
  throw Error(mode==='lost'?'reply_lost':'management_http_403')
  }
  return write(key,on)
  }
  route('B',true);await tick(5);await engine.reload();clock.advance(65000);await tick(6)
  expect(active()).toBe('A')
  expect(engine.single.current('')).toBe('A')
},['A','B','C'])

for(const held of [false,true])scenario('outside-held-'+held,{singleAccount:false,...hours,observationFailureBuckets:1},async({engine,host,tick,route,submit,clock,row,active})=>{
  if(held){host.probeReply={outcome:'fail'};submit('A');await tick(3)}else{route('A',false);await tick(2)}
  route('A',true);await tick(2);expect(active()).toContain('A');if(held)expect(row('A').manual).toBe('manual_on');clock.advance(60000);await tick(4);await engine.reload();await tick(3)
  expect(row('A').schedule_override).toBe(0)
  expect(active()).toBe('-')
})

for(const late of [false,true])scenario('inflight-late-'+late,{},async({engine,host,tick,submit,send,db,drain})=>{
  await tick(5);const started=Promise.withResolvers(),finish=Promise.withResolvers();let forwarded=0,aborted=0
  host.forwardConversation=async(...params)=>{forwarded++;params[5].addEventListener('abort',()=>aborted++);return new Response(new ReadableStream({start(controller){controller.enqueue(new Uint8Array([1]))}}))}
  host.probeOnce=async()=>{started.resolve();return finish.promise}
  let reply;if(!late)reply=await send();const id=submit('A');engine.fillSlots();await started.promise
  if(late)reply=await send();const leases=engine.single.leases.size;finish.resolve({outcome:'fail'});await drain();await reply.body.cancel().catch(()=>{})
  const history=db.query('SELECT category,evidence_json FROM history WHERE run_id=?').get(id)
  expect(forwarded).toBe(1)
  expect(leases).toBe(1)
  expect(aborted).toBe(1)
  expect(history.category).toBe('fail')
  expect(JSON.parse(history.evidence_json).some(item=>item.reviewRequired)).toBe(true)
})

for(const batchFirst of [false,true])scenario('batch-first-'+batchFirst,{},async({engine,db,host,tick,submit})=>{
  await tick(5);host.calls=[]
  const batch=()=>engine.submit({source:'batch',mode:'quality',accountKeys:['A','B'],requestId:'batch'}).jobIds
  let ids,manual
  if(batchFirst){ids=batch();manual=submit('B')}else{submit('A');manual=submit('B');ids=batch()}
  await tick(6)
  expect(host.calls.filter(([key])=>key==='B')).toHaveLength(1)
  expect(ids).toContain(manual)
  expect(db.query('SELECT state FROM jobs WHERE job_id=?').get(manual).state).toBe('done')
  expect(db.query('SELECT count(*) AS total FROM history WHERE run_id=?').get(manual).total).toBe(1)
})

for(const singleAccount of [false,true])for(const finishMs of [59999,60000,60001])scenario('late-fail-'+singleAccount+'-'+finishMs,{singleAccount,...hours,accountHoursStart:'00:02',probe:false,candy:true,observationFailureBuckets:1},async({engine,db,clock,host,tick,submit,active,drain,row,send})=>{
  submit('A','candy');await tick(5);host.calls=[];host.writes=[]
  const start=Promise.withResolvers(),end=Promise.withResolvers()
  host.runPinned=async account=>{host.calls.push(account.accountKey);start.resolve();return end.promise}
  clock.advance(58000);const job=submit('A','candy');engine.fillSlots();await start.promise
  clock.advance(finishMs-58000)
  if(finishMs>60000)await engine.tick()
  end.resolve({outcome:'completed',text:'20'});await drain();clock.advance(Math.max(0,60000-finishMs));await tick(4);const closed=active();clock.advance(60000);await tick(6)
  host.forwardConversation=async row=>new Response(row.accountKey)
  const status=singleAccount?(await send()).status:null
  expect(db.query('SELECT result FROM attempts WHERE job_id=?').get(job).result).toBe('fail')
  expect(db.query('SELECT category FROM history WHERE run_id=?').get(job).category).toBe('fail')
  expect(closed).toBe('-')
  expect(row('A').quality).toBe('degraded')
  expect(active()).toBe('-')
  if(singleAccount)expect(status).toBe(503)
},['A'])
scenario('网关取凭据等待不占用混合探针发送间隔',{monitorEnabled:true,singleAccount:false,monitorSeconds:60,cialloSeconds:60},async({engine,clock,host})=>{
  const sent=[]
  const gateway=new MagpieHost({now:clock.now,key:async()=>{if(!sent.length)clock.advance(12000);return 'test'},fetcher:async()=>{
    sent.push(clock.now());return Response.json({status:'completed',output:[]})
  }})
  host.runPinned=gateway.runPinned.bind(gateway)
  for(const delta of [0,48000,12000]){
    clock.advance(delta);engine.monitor.tick();await engine.monitor.drain()
  }
  expect(sent).toHaveLength(2)
  expect(sent[1]-sent[0]).toBe(60000)
},['A'])

for(const cialloSeconds of [60,3600])for(const delay of [0,12000])scenario('probe-latency-'+cialloSeconds+'-'+delay,{monitorEnabled:true,singleAccount:false,monitorSeconds:60,cialloSeconds},async({engine,clock,host})=>{
  const reference=clock.now(),sent=[];const monitor=engine.monitor
  host.eligibility=async()=>{if(!sent.length)clock.advance(delay);return host.status}
  host.runPinned=async(account,plan,prompt)=>{sent.push([clock.now()-reference,prompt.slice(0,5)]);return {outcome:'completed',text:'21'}}
  monitor.tick();await monitor.drain();clock.advance(60000-delay);monitor.tick();await monitor.drain()
  if(delay){expect(sent.length).toBe(1);clock.advance(delay);monitor.tick();await monitor.drain()}
  expect(sent.map(item=>item[0])).toEqual([delay,60000+delay])
},['A'])

for(const manual of [false,true])scenario('dual-'+manual,{},async({engine,host,clock,tick,submit,active,row,route})=>{
  await tick(5);submit('B');await tick(4)
  if(manual){route('A',false);await tick(6)}else{route('B',true);await tick(6)}
  expect(active()).toBe('B');host.writes=[]
  host.rows[0].observedOn=true
  for(let turn=0;turn<4;turn++){clock.advance(30000);await engine.reload();await tick(3)}
  expect(active()).toBe('B')
  expect(row('A').observed_on).toBe(0)
  if(manual)expect(row('A').manual).toBe('manual_off')
})

for(const batchFirst of [false,true])scenario('running-batch-first-'+batchFirst,{},async({engine,host,db,tick,submit})=>{
  await tick(4);const calls=[];const start=Promise.withResolvers(),release=Promise.withResolvers()
  host.probeOnce=async account=>{calls.push(account.accountKey);start.resolve();return release.promise}
  submit('A');engine.fillSlots();await start.promise
  const batch=()=>engine.submit({source:'batch',mode:'quality',accountKeys:['A','B'],requestId:'batch'}).jobIds
  let manual,ids
  if(batchFirst){ids=batch();manual=submit('B')}else{manual=submit('B');ids=batch()}
  release.resolve({outcome:'pass'});await tick(6)
  expect(calls).toEqual(['A','B'])
  expect(ids).toContain(manual)
  expect(db.query('SELECT state FROM jobs WHERE job_id=?').get(manual).state).toBe('done')
  expect(db.query('SELECT count(*) AS total FROM history WHERE run_id=?').get(manual).total).toBe(1)
})
