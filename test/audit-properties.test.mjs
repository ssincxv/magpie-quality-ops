import {test,expect} from 'bun:test';
import {readQuota} from '../src/host/eligibility.mjs';
import {openStore} from '../src/db/open.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {FakeHost,FakeClock} from './support/fakes.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {getAccount,getRule,appState,saveSettings,selectAccounts} from '../src/db/catalog.mjs';
import {setCap,noteExposure,noteStability,readCap} from '../src/db/stability.mjs';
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

async function acquire(engine){
  const waiting=engine.window.acquire('session','gpt-test',AbortSignal.timeout(1200));
  for(let step=0;step<4;step++){await Bun.sleep(15);await engine.tick()}
  const lease=await waiting;
  lease.release();
  return lease.target.accountKey;
}
for(const threshold of [1,2,4])test('明确失败不等待下一项，也不能继续转发 '+threshold,()=>lab({dynamicWindow:true,observationFailureBuckets:threshold},async({host,tick,check,engine,account,db,save})=>{
  await tick();await tick();
  const lease=await engine.window.acquire('active','gpt-test',AbortSignal.timeout(500));
  host.probeReply={outcome:'fail'};
  let continued=false;
  host.runPinned=async()=>{continued=true;save({enabled:false});return host.textReply};
  await check();
  expect(continued).toBe(false);
  expect(lease.signal.aborted).toBe(true);
  lease.release();
  expect(account().observed_on).toBe(0);
  expect(db.query("SELECT count(*) AS count FROM holds WHERE reason='quality'").get().count).toBe(1);
}));
for(const cap of [1,50,99])test('触顶时保留备用准入，Free 月窗不受限 '+cap,async()=>{
  await lab({dynamicWindow:true,coldStartCount:1},async({db,clock,host,engine,tick})=>{
    host.rows=new FakeHost().rows;
    const rows=await engine.reload();
    selectAccounts(db,appState(db).config_rev,['A','B'],rows,clock.now());
    host.status.quota.five={state:'ok',used:cap};setCap(db,'A',cap,clock.now());
    await tick();await tick();expect(await acquire(engine)).toBe('B');
  });
  await lab({dynamicWindow:true},async({db,clock,host,engine,tick})=>{
    const row=host.rows[0];
    host.status.quota=readQuota({data:[{provider:'codex',user:row.user,plan:'free',readAt:new Date(clock.now()).toISOString(),windows:[{name:'30 days',used:2}]}]},row,clock.now());
    setCap(db,'A',cap,clock.now());await tick();await tick();
    expect(host.status.quota.five.state).toBe('not_applicable');
    expect(await acquire(engine)).toBe('A');
  });
});
for(const mode of ['probe','candy'])test('单测后旧结论到期须补齐完整检测 '+mode,()=>lab({dynamicWindow:true},async({clock,host,tick,engine,check,due})=>{
  await tick();await tick();clock.advance(240000);await check(mode);clock.advance(61000);await tick();
  expect(due()-clock.now()).toBe(239000);
  const before=host.calls.length;
  expect(await acquire(engine)).toBe('A');
  expect(host.calls.length-before).toBe(2);
}));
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
for(const cap of [30,70,99])test('稳定触顶允许试升一级，同毫秒失败不能被覆盖 '+cap,()=>lab({},async({db,clock})=>{
  db.query("INSERT INTO stability_caps VALUES (?,?, 'auto',0,NULL,'recurrent_recovery')").run('A',cap);
  const context={load:1,model:'gpt-test'};
  for(let index=0;index<=6;index++){
    const started=clock.now()+index*18000000;
    const quota={five:{used:cap,resetAt:started+17999000},report:{readAt:started}};
    for(let request=0;request<3;request++)noteExposure(db,'A',quota,started);
    if(index===0)noteStability(db,'A',quota,'first_failure',context,started,started+1);
    noteStability(db,'A',quota,'healthy',context,started,started+1);
    expect(readCap(db,'A').cap).toBe(index===6?cap+1:cap);
  }
  expect(db.query('SELECT count(*) AS count FROM stability_samples').get().count).toBe(8);
}));

for(const threshold of [1,2])test('失败后提交前取消仍保留隔离 '+threshold,()=>lab({dynamicWindow:true,observationFailureBuckets:threshold},async({host,db,tick,engine,check,save})=>{
  await tick();await tick();
  const lease=await engine.window.acquire('active','gpt-test',AbortSignal.timeout(500));
  host.capabilities.credentialEvidence=true;
  let reads=0;
  host.readCredentialEvidence=async()=>{
    if(++reads===2)save({enabled:false});
    return {epoch:'test'};
  };
  host.probeReply={outcome:'fail'};
  await check();
  expect(reads).toBe(2);
  expect(lease.signal.aborted).toBe(true);
  lease.release();
  expect(db.query("SELECT count(*) AS total FROM jobs JOIN attempts USING(job_id) WHERE state='cancelled' AND result='fail'").get().total).toBe(1);
  expect(db.query("SELECT reason FROM holds WHERE account_key='A'").get().reason).toBe('quality');
}));

test('旧样本表升级后重复打开仍保留同一毫秒的所有结论',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'quality-samples-'));
  const path=join(directory,'test.sqlite');
  let db=openStore(path);
  try{
    const {syncAccounts}=await import('../src/db/catalog.mjs');
    syncAccounts(db,new FakeHost().rows,'lab');
    db.exec(`DROP TABLE stability_samples;
      CREATE TABLE stability_samples(account_key TEXT,observed_at INTEGER,window_end INTEGER,used REAL,outcome TEXT,context_json TEXT,PRIMARY KEY(account_key,observed_at));
      INSERT INTO stability_samples VALUES('A',100,NULL,NULL,'first_failure','{}')`);
    db.close();db=openStore(path);
    noteStability(db,'A',null,'healthy',{},99,100);
    db.close();db=openStore(path);
    expect(db.query('SELECT outcome FROM stability_samples ORDER BY rowid').all()).toEqual([{outcome:'first_failure'},{outcome:'healthy'}]);
  }finally{db.close();rmSync(directory,{recursive:true,force:true})}
});

test('手动检测被取消后仍写入测试历史',()=>lab({dynamicWindow:false},async({db,host,engine,tick})=>{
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
