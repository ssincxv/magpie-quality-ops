import {test,expect} from 'bun:test';
import {readQuota} from '../src/host/eligibility.mjs';
import {openStore} from '../src/db/open.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {FakeHost,FakeClock} from './support/fakes.mjs';
import {getAccount,getRule,appState,saveSettings,selectAccounts} from '../src/db/catalog.mjs';
import {setCap,readCap} from '../src/db/stability.mjs';
async function lab(patch,run){
  const db=openStore(':memory:'),clock=new FakeClock(),host=new FakeHost();
  host.rows=host.rows.slice(0,1);
  const engine=new Engine(db,host,{now:clock.now});
  const save=values=>saveSettings(db,appState(db).config_rev,values,clock.now());
  const tick=async()=>{await engine.tick();while(engine.running.size)await Promise.all(engine.running)};
  const check=async(mode='quality')=>{
    engine.submit({source:'manual',mode,accountKey:'A',requestId:crypto.randomUUID()});
    await tick();await tick();
  };
  const account=()=>getAccount(db,'A'),due=()=>getRule(db,'A').next_quality;
  try{
    const rows=await engine.reload();
    save({model:'gpt-test',effort:'medium',probe:true,candy:true,htmlAuto:false,qualityMinutes:5,observationMinutes:1,observationFailureBuckets:2,...patch});
    selectAccounts(db,appState(db).config_rev,['A'],rows,clock.now());
    await run({db,clock,host,engine,check,save,tick,account,due});
  }finally{await engine.stop();db.close()}
}

for(const block of ['login','limit','quota'])test('观察期等待宿主恢复且不重复写跳过 '+block,()=>lab({},async({db,host,check,clock,tick,account})=>{
  await check();host.probeReply={outcome:'fail'};await check();
  const before=host.calls.length,original=structuredClone(host.status);
  if(block==='login')host.status.login='required';
  if(block==='limit')Object.assign(host.status,{cooldown:'active',until:clock.now()+300000});
  if(block==='quota')host.status.quota.five.state='full';
  for(let step=0;step<5;step++){clock.advance(60000);await tick();await tick()}
  expect(host.calls.length).toBe(before);
  expect(db.query("SELECT count(*) AS count FROM history WHERE source='scheduled' AND category='skip'").get().count).toBeLessThanOrEqual(1);
  host.status=original;host.probeReply={outcome:'pass'};
  for(let step=0;step<2;step++){clock.advance(60000);await tick();await tick()}
  expect(host.calls.length).toBe(before+2);
  expect(account().observed_on).toBe(1);
}));
for(const minutes of [1,5,60])test('观察间隔切换与回拨 '+minutes,()=>lab({observationMinutes:minutes},async({clock,check,host,db,save})=>{
  host.probeReply={outcome:'fail'};await check();clock.advance(10000);
  const next=minutes===1?5:1;
  save({observationMinutes:next});
  const read=()=>db.query('SELECT next_at,failures FROM quality_observations').get();
  expect(read().next_at-clock.now()).toBe(next*60000-10000);
  clock.advance(-600000);await check();
  expect(read()).toMatchObject({failures:1,next_at:clock.now()+next*60000});
}));
test('检测失败、恢复和跨窗口巡检不改动手动上限',()=>lab({},async({db,host,clock,check})=>{
  const fixed=setCap(db,'A',70,clock.now());
  for(const outcome of ['fail','pass','pass']){
    host.probeReply={outcome};
    await check();
    expect(readCap(db,'A')).toEqual(fixed);
    clock.advance(5*3600000);
  }
}));

test('手动检测被取消后仍写入测试历史',()=>lab({},async({db,host,engine,tick})=>{
  const entered=Promise.withResolvers();const release=Promise.withResolvers();
  host.runPinned=async()=>{entered.resolve();await release.promise;return host.textReply;};
  engine.submit({source:'manual',mode:'quality',accountKey:'A',requestId:'cancelled-history'});
  await engine.tick();await entered.promise;
  [...engine.jobControllers.values()][0].abort();
  release.resolve();
  while(engine.running.size)await Promise.all(engine.running);
  const record=db.query("SELECT source,category,evidence_json FROM history WHERE source='manual' ORDER BY finished_at DESC LIMIT 1").get();
  expect(record).toMatchObject({source:'manual',category:'skip'});
  expect(record.evidence_json).toContain('cancelled');
}));
