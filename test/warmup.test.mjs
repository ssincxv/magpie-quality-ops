import {test,expect} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {appState,saveSettings} from '../src/db/catalog.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {MagpieHost} from '../src/host/magpie.mjs';
import {warmNext} from '../src/runtime/warmup.mjs';
import {FakeClock,FakeHost} from './support/fakes.mjs';

const hour=3600000;
async function fixture(run){
  const db=openStore(':memory:'),host=new FakeHost(),clock=new FakeClock();
  const engine=new Engine(db,host,{now:clock.now});
  const save=patch=>saveSettings(db,appState(db).config_rev,patch,clock.now());
  const check=()=>warmNext(engine,engine.work.signal);
  try{
    await engine.reload();save({model:'gpt-test',effort:'medium'});
    host.eligibility=async()=>({...host.status,quota:{five:{state:'ok',used:0,resetAt:clock.now()+5*hour},
      week:{state:'ok',used:0,resetAt:clock.now()+168*hour},report:{readAt:clock.now()}}});
    host.warmup=async(account,model,signal,guard)=>{expect(guard()).toBe(true);host.calls.push([account.accountKey,model]);return true;};
    await check();expect(host.calls).toEqual([]);
    db.exec("INSERT INTO warmups(account_key,enabled) VALUES('B',1)");
    await run({db,clock,host,save,check});
  }finally{await engine.stop();db.close();}
}

for(const warmFive of [true,false])for(const warmWeek of [true,false])test('预热按周期独立触发，同到期合并 '+[warmFive,warmWeek],()=>fixture(async({host,clock,save,check,db})=>{
  const revision=appState(db).routing_rev;
  save({warmFive,warmWeek});expect(appState(db).routing_rev).toBe(revision);
  await Promise.all([check(),check()]);
  clock.advance(hour);await check();
  expect(host.calls).toEqual(warmFive||warmWeek?[['B','gpt-test']]:[]);
  clock.advance(4*hour);await check();
  expect(host.calls.length).toBe(warmFive?2:Number(warmWeek));
  clock.advance(163*hour);await check();
  expect(host.calls.length).toBe(warmFive?3:2*Number(warmWeek));
}));

test('运行中窗口、冷却、手动停用、查询时取消预热均不发送',()=>fixture(async({host,clock,save,check,db})=>{
  save({warmWeek:false});
  const read=host.eligibility;
  host.eligibility=async()=>{
    const snapshot=await read();snapshot.quota.five.resetAt-=hour;return snapshot;
  };
  await check();clock.advance(hour);
  host.eligibility=read;host.status.cooldown='active';await check();clock.advance(hour);
  host.status.cooldown='clear';db.exec("UPDATE accounts SET manual='manual_off'");await check();clock.advance(hour);
  db.exec("UPDATE accounts SET manual='auto'");
  host.eligibility=async()=>{db.exec('UPDATE warmups SET enabled=0');return read();};
  await check();expect(host.calls).toEqual([]);
}));

test('发送前取消不会占用本周期的预热次数',()=>fixture(async({host,clock,check,db})=>{
  const send=host.warmup;
  host.warmup=async()=>{throw Error('stale_intent');};
  await check();
  expect(db.query('SELECT five_at,week_at,sent_at FROM warmups').get()).toEqual({five_at:null,week_at:null,sent_at:null});
  host.warmup=send;clock.advance(60000);await check();
  expect(host.calls).toEqual([['B','gpt-test']]);
}));

test('预热绑定网关账号，关闭后不再发出请求',async()=>{
  const calls=[];
  const host=new MagpieHost({fetcher:async(url,options)=>{
    calls.push([new URL(url).pathname,options.headers.get('X-Magpie-Account'),JSON.parse(options.body).model]);
    return Response.json({status:'completed'});
  }});
  const account={pin:'codex/B'};
  expect(await host.warmup(account,'gpt-test',undefined,()=>true)).toBe(true);
  await expect(host.warmup(account,'gpt-test',undefined,()=>false)).rejects.toThrow('stale_intent');
  expect(calls).toEqual([['/v1/responses','codex%2FB','codex/gpt-test']]);
});
