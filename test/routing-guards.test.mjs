import {test,expect} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {appState,getAccount,getRule,saveSettings,syncProviderRules} from '../src/db/catalog.mjs';
import {setCap} from '../src/db/stability.mjs';
import {MagpieHost} from '../src/host/magpie.mjs';
import {admitConversation} from '../src/http/admission.mjs';
import {apiHandler} from '../src/http/routes.mjs';
import {userAction,holdsFor} from '../src/runtime/actions.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {FakeClock,FakeHost} from './support/fakes.mjs';

async function fixture(settings,run){
  const db=openStore(':memory:'),clock=new FakeClock(),host=new FakeHost();
  const engine=new Engine(db,host,{now:clock.now,syncProviderPool:syncProviderRules});
  const tick=async()=>{await engine.tick();while(engine.running.size)await Promise.all(engine.running);};
  const check=async()=>{
    engine.submit({source:'manual',mode:'quality',accountKey:'A',requestId:crypto.randomUUID()});
    engine.fillSlots();await Promise.all(engine.running);
  };
  const route=(enabled,key='A')=>userAction(db,key,enabled,getAccount(db,key).intent_rev,crypto.randomUUID(),clock.now());
  try{
    saveSettings(db,appState(db).config_rev,{model:'gpt-test',effort:'medium',htmlAuto:false,probe:false,candy:true,observationFailureBuckets:1,...settings},clock.now());
    await engine.reload();await run({db,host,engine,clock,tick,check,route});
  }finally{await engine.stop();db.close();}
}

const quota=(now,used,age)=>({report:{readAt:now-age},week:{state:'ok',used:2},five:{state:used>=100?'full':'ok',used,resetAt:now+3600000}});

for(const stage of ['复核中','写入前','新窗口'])test('自动恢复在宿主写入前核对最新满额读数 '+stage,()=>fixture({},async({engine,host,clock,tick,check,route})=>{
  const now=clock.now();route(false);await tick();host.status.quota=quota(now,20,5000);await check();
  const full=()=>engine.updateAccountStatus('A',{quota:quota(now,100,1000)});
  const read=host.eligibility.bind(host),write=host.setRouting.bind(host);
  host.eligibility=async account=>{
    const pending=await read(account);
    if(account.accountKey==='A' && stage!=='写入前'){
      full();
      if(stage==='新窗口'){
        pending.quota=quota(now,5,0);
        pending.quota.five.resetAt+=5*3600000;
      }
    }
    return pending;
  };
  host.setRouting=async(key,on,guard)=>{
    if(stage==='写入前')full();
    if(!guard())throw Error('stale_intent');
    return write(key,on);
  };
  await tick();expect(host.rows[0].observedOn).toBe(stage==='新窗口');
  expect(host.writes).toEqual(stage==='新窗口'?[['A',false],['A',true]]:[['A',false]]);
}));

test('多账号固定上限包含边界，低于上限才恢复，周额度仍独立保护',()=>fixture({},async({db,host,clock,tick,check})=>{
  setCap(db,'A',80,clock.now());
  let used=79,week='ok';
  host.eligibility=async account=>account.accountKey==='A'?{...host.status,quota:{...quota(clock.now(),used,0),week:{state:week}}}:host.status;
  await check();await tick();expect(host.writes).toEqual([]);
  used=80;clock.advance(60000);await tick();expect(host.writes).toEqual([['A',false]]);
  used=85;await check();await tick();expect(holdsFor(db,'A')).toContain('quota');
  used=10;week='full';clock.advance(60000);await tick();expect(host.writes).toHaveLength(1);
  week='ok';clock.advance(60000);await tick();expect(host.writes).toEqual([['A',false],['A',true]]);
}));

test('达到固定上限不再发送定时检测，调高后能按最新上限恢复',()=>fixture({},async({db,host,clock,tick,engine,check})=>{
  host.status.quota=quota(clock.now(),75,0);await check();await tick();host.calls.length=0;
  setCap(db,'A',75,clock.now());clock.advance(31*60000);
  host.status.quota=quota(clock.now(),75,0);await tick();await Promise.all(engine.running);await tick();
  expect(host.calls.filter(([key])=>key==='A')).toEqual([]);
  expect(host.rows[0].observedOn).toBe(false);
  clock.advance(1000);host.status.quota=quota(clock.now(),75,0);setCap(db,'A',76,clock.now());
  await tick();await Promise.all(engine.running);await tick();
  expect(host.rows[0].observedOn).toBe(true);
}));

test('宿主即将写入时刚调低上限，不能继续启用',()=>fixture({},async({db,host,clock,tick,route,check})=>{
  route(false);await tick();host.status.quota=quota(clock.now(),75,0);await check();
  const write=host.setRouting.bind(host);
  host.setRouting=async(key,on,guard)=>{
    setCap(db,key,75,clock.now());
    if(!guard())throw Error('stale_intent');
    return write(key,on);
  };
  await tick();expect(host.writes).toEqual([['A',false]]);
}));

test('多账号定时通过不覆盖手动停用，用户主动复测通过仍可恢复',()=>fixture({},async({db,host,clock,tick,engine,route,check})=>{
  await check();route(false);await tick();clock.advance(31*60000);
  await tick();await Promise.all(engine.running);await tick();
  expect(getAccount(db,'A')).toMatchObject({observed_on:0,manual:'manual_off'});
  expect(host.writes).toEqual([['A',false]]);
  await check();await tick();expect(host.writes).toEqual([['A',false],['A',true]]);
}));

test('宿主重开隔离账号时呈现真实状态并重关，不授予手动例外',()=>fixture({},async({db,host,engine,clock,check,tick,route})=>{
  host.textReply={outcome:'completed',text:'20'};await check();await tick();
  expect(host.rows[0].observedOn).toBe(false);host.rows[0].observedOn=true;
  const handler=apiHandler({db,engine,host,now:clock.now,sessions:{has:()=>true}},3468);
  const url=new URL('http://localhost/api/overview');const overview=await (await handler(new Request(url),url)).json();
  expect(overview.accounts.find(account=>account.accountKey==='A')).toMatchObject({observedOn:true,hostReserve:false,manual:'auto',holds:['quality']});
  await tick();await engine.reload();await tick();
  expect(host.writes).toEqual([['A',false],['A',false]]);expect(holdsFor(db,'A')).toEqual(['quality']);
  route(true);await tick();await engine.reload();await tick();
  expect(host.rows[0].observedOn).toBe(true);expect(getAccount(db,'A').manual).toBe('manual_on');
}));

test('隔离账号被重开且额度读取异常时仍执行关停',()=>fixture({},async({host,engine,tick,check})=>{
  host.textReply={outcome:'completed',text:'20'};await check();await tick();
  host.rows[0].observedOn=true;await engine.reload();
  host.eligibility=async()=>{throw Error('quota_unavailable')};
  await tick();expect(host.rows[0].observedOn).toBe(false);
  expect(host.writes).toEqual([['A',false],['A',false]]);
}));

test('真实适配器仅为新 OAuth 账号安排首检，Key 不自动关停且保留手动调度',async()=>{
  const db=openStore(':memory:'),clock=new FakeClock(),writes=[];
  const records=[{provider:'codex',kind:'account',id:'first',pin:'codex/first',user:'test',on:true}];
  const host=new MagpieHost({address:'localhost',instance:'lab',now:clock.now,key:async()=>crypto.randomUUID(),fetcher:async url=>{
    const path=new URL(url).pathname;
    if(path==='/v1/magpie/accounts')return Response.json({data:records});
    if(path==='/v1/magpie/admin/providers')return Response.json({providers:[{id:'codex',off:false,account:{agent:'codex'},keyList:[{id:'mock'}]}]});
    if(path.startsWith('/v1/magpie/admin/keys/')){records[1].on=path.endsWith('/on');writes.push(records[1].on);return Response.json({ok:true})}
    return Response.json({data:[]});
  }});
  const engine=new Engine(db,host,{now:clock.now,syncProviderPool:syncProviderRules});
  try{
    await engine.reload();records.push({provider:'codex',kind:'key',id:'mock',pin:'codex/mock',on:true});
    const key=(await engine.reload()).find(row=>row.kind==='key').accountKey;
    await engine.tick();expect(writes).toEqual([]);expect(records[1].on).toBe(true);
    expect(getAccount(db,key)).toMatchObject({import_pending:0,import_ready_at:null});expect(getRule(db,key)?.selected).toBeFalsy();
    for(const enabled of [false,true]){
      userAction(db,key,enabled,getAccount(db,key).intent_rev,crypto.randomUUID(),clock.now());await engine.tick();
    }
    expect(writes).toEqual([false,true]);
    records[1].on=false;
    db.query('UPDATE accounts SET import_pending=1,import_ready_at=? WHERE account_key=?').run(clock.now()+60000,key);
    await engine.reload();await engine.tick();
    expect(getAccount(db,key)).toMatchObject({import_pending:0,import_ready_at:null,observed_on:0});
    expect(writes).toEqual([false,true]);
  }finally{await engine.stop();db.close()}
});
