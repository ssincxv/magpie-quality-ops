import {test,expect} from "bun:test";
import {openStore} from '../src/db/open.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {appState,saveSettings} from '../src/db/catalog.mjs';
import {FakeHost,FakeClock} from './support/fakes.mjs';
import {apiHandler} from '../src/http/routes.mjs';
import {sessions} from '../src/http/session.mjs';
import {readQuotaCard} from '../src/host/eligibility.mjs';
export const iso=value=>new Date(value).toISOString();
export const hour=3600000;
export const raw=(account,time,used=0,count=1,start=time)=>({provider:'codex',user:account.user,readAt:iso(time),plan:'plus',resets:{count,until:iso(time+24*hour)},windows:[{name:'5 hours',used,resetsAt:iso(start+5*hour)},{name:'7 days',used:3,resetsAt:iso(start+168*hour)}]});
export const quota=(account,time,used,count,start)=>readQuotaCard(raw(account,time,used,count,start),account,time);
export async function run(test){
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
import {MagpieHost} from '../src/host/magpie.mjs';
import {selectAccounts} from '../src/db/catalog.mjs';
import {recordTrials,trialReport} from '../src/db/quota-trials.mjs';
for(const action of ['automatic','candy','html','dog','deep'])for(const event of ['control','prior','full','hours','login'])test(action+' '+event,()=>run(async({host,engine,account,api,db,rows,save,clock})=>{
  save({accountHoursEnabled:true,accountHoursStart:'00:00',accountHoursEnd:'00:01',timeZone:'UTC',quotaProtection:true});
  selectAccounts(db,appState(db).config_rev,['A'],rows,clock.now());
  await api('accounts/A/warmup',{enabled:true});
  clock.advance(59800);
  let calls=0,keys=0;
  const status=()=>({...host.status,quota:quota(account,clock.now(),0)});
  host.eligibility=async()=>status();
  const change=()=>{clock.advance(event==='hours'?201:1);if(event==='full'||event==='prior')host.status={...host.status,quota:quota(account,clock.now(),100)};
    if(event==='login')host.status.login='required';
    engine.updateAccountStatus('A',host.status);};
  if(event==='prior')change();
  host.eligibility=async()=>({...host.status,quota:quota(account,clock.now(),['prior','full'].includes(event)&& (keys || event==='prior')?100:0)});
  const adapter=new MagpieHost({now:clock.now,detectionStore:db,key:async()=>{if(!keys++ && !['prior','control'].includes(event))change();return 'fake'},fetcher:async()=>{calls++;return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'21'}]}]});}});
  host.warmup=adapter.warmup.bind(adapter);host.runPinned=adapter.runPinned.bind(adapter);
  if(action==='automatic'){save({monitorEnabled:true});engine.monitor.tick();await engine.monitor.drain();}
  else if(action==='candy' || action==='html'){
    engine.render=async()=>{throw Error('render_failed')};
    engine.submit({accountKey:'A',mode:action,source:'manual',requestId:crypto.randomUUID()});
    engine.fillSlots();await Promise.all(engine.running);
  }
  else{engine.monitor.start('A',action);await engine.monitor.drain();}
  expect(calls).toBe(event==='control'?(action==='deep'?20:1):0);
}));
for(const delay of [-1,0,1])test('额度时间差 '+delay,()=>run(async({clock,host,api,account})=>{
 const stamp=clock.now();clock.advance(5);
 const wait=Promise.withResolvers(),ready=Promise.withResolvers();let calls=0;
 host.refreshQuotaForDisplay=async()=>{if(!calls++){ready.resolve();await wait.promise;return {login:'ok',quota:quota(account,stamp+delay,20,1,stamp-100000)}}return {login:'ok',quota:quota(account,stamp,100,0,stamp-100000)}};
 const query=()=>api('accounts/A/quota',{}).then(([status,data])=>[status,data.quota?.five.used,data.resetCredits?.count,data.resetRead]);
 const first=query();await ready.promise;const fresh=await query();wait.resolve();expect(fresh).toEqual([200,100,0,true]);expect(await first).toEqual(delay>0?[200,20,1,true]:[200,100,0,false]);
}));
for(const routes of [[],null,[null],[{tries:{}}],[{tries:[{id:1}],order:[null]}],[{}]])test('异常活动 '+JSON.stringify(routes),()=>run(async({host,api,clock})=>{
 const adapter=new MagpieHost({now:clock.now,key:async()=>'fake',fetcher:async()=>Response.json({routes})});
 host.accountActivity=adapter.accountActivity.bind(adapter);
 const [status,data]=await api('overview');expect(status).toBe(200);expect(data.accounts).toHaveLength(2);
}));
const period=18000000,start=Date.UTC(2026,0,1);
for(const cache of [19,20,21,39,40,41])test('缓存比例边界 '+cache,()=>{
 const db=openStore(':memory:');
 for(let index=0;index<4;index++)for(const used of [0,10,100]){
   const readAt=start+index*period+used*60000,resetAt=start+(index+1)*period;
   const portion=index<3?30:cache;
   recordTrials(db,[{key:'A',plan:'p',kind:'five',used,readAt,resetAt,tokens:100*used,usd:used,input:(80-portion)*used,output:20*used,cacheRead:portion*used,cacheWrite:0,model:'test',complete:true}],readAt);
 }
 const report=trialReport(db,start+4*period).windows.five;
 db.close();expect(report.scores.filter(row=>row.method==='similar')).toHaveLength(cache>=20 && cache<=40?2:0);
});
