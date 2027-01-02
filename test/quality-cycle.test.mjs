import {test,expect} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {appState,getAccount,getRule,getSettings,saveSettings,selectAccounts} from '../src/db/catalog.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {fingerprintDetector} from '../src/domain/fingerprint.mjs';
import {reconcileDue} from '../src/runtime/reconcile.mjs';
import {FakeClock,FakeHost} from './support/fakes.mjs';

const minute=60000;

async function fixture(run,patch={}){
  const db=openStore(':memory:'),host=new FakeHost(),clock=new FakeClock();
  const start=()=>new Engine(db,host,{now:clock.now,render:async()=>null});
  let engine=start();
  const save=values=>saveSettings(db,appState(db).config_rev,values,clock.now());
  const tick=async()=>{
    await engine.tick();
    while(engine.running.size)await Promise.all(engine.running);
    await engine.tick();
  };
  const check=async(mode='quality')=>{
    engine.submit({source:'manual',mode,accountKey:'A',requestId:crypto.randomUUID()});
    await tick();
  };
  const cycle=()=>db.query("SELECT * FROM quality_cycles WHERE account_key='A'").get();
  const due=()=>getRule(db,'A').next_quality;
  const account=()=>getAccount(db,'A');
  const restart=async()=>{await engine.stop();engine=start();await engine.reload();};
  try{
    const rows=await engine.reload();
    save({model:'gpt-test',effort:'medium',probe:true,candy:true,htmlAuto:false,qualityMinutes:10,
      restMinutes:15,secondRestMinutes:30,thirdRestMinutes:60,lastRestMinutes:90,unknownRetryMinutes:5,observationFailureBuckets:1,...patch});
    selectAccounts(db,appState(db).config_rev,['A'],rows,clock.now());
    await run({host,clock,check,tick,cycle,due,account,restart,db,save,engine});
  }finally{await engine.stop();db.close();}
}

test('换票后按组内配置补测，指纹通过即恢复，不重复请求糖果或指纹',async()=>{
  const model='gpt-6-luna';
  for(const candy of [false,true])await fixture(async({db,host,check,account,save})=>{
    host.probeReply={outcome:'unknown',code:'new_ticket'};
    const send=host.runPinned.bind(host);
    host.runPinned=async(...args)=>{
      const response=await send(...args);
      return args[3]?{outcome:'unknown',code:'no_final'}:response;
    };
    await check('probe');
    expect(account()).toMatchObject({quality:'pending',observed_on:0});
    host.rows[0].models[0].id=model;
    save({model,candy,fingerprint:true});
    host.calls=[];
    const library=await fingerprintDetector(db,model),original=library.detector;
    library.detector={analyze:outputs=>({decision:'scored',prediction:model,used_outputs:outputs.length,probability:0.99})};
    try{await check('probe');}finally{library.detector=original;}
    expect(host.calls.map(call=>call[1])).toEqual(['probe',...(candy?['candy']:[]),'fingerprint','fingerprint','fingerprint']);
    expect(account()).toMatchObject({quality:'healthy',observed_on:1});
    expect(host.writes).toEqual([['A',false],['A',true]]);
    expect(db.query('SELECT mode,category FROM history ORDER BY rowid DESC LIMIT 1').get())
      .toEqual({mode:candy?'probe+candy+fingerprint':'probe+fingerprint',category:'pass'});
  });
});

test('待判定账号手动指纹通过恢复启用，下一轮缺票和补测无结论不抹掉满血',()=>fixture(async({db,host,clock,check,account,cycle,due,tick,save})=>{
  const model='gpt-6-luna';
  host.rows[0].models[0].id=model;
  save({model,candy:false});
  host.probeReply={outcome:'unknown',code:'probe_no_second_ticket',gatewayRequestCount:2};
  host.textReply={outcome:'unknown',code:'no_final'};
  await check('probe');
  expect(account()).toMatchObject({quality:'pending',observed_on:0});
  expect(db.query("SELECT reason FROM holds WHERE account_key='A'").all()).toEqual([{reason:'baseline'}]);
  const library=await fingerprintDetector(db,model);
  const original=library.detector;
  library.detector={analyze:outputs=>({decision:'scored',prediction:model,used_outputs:outputs.length,probability:0.95})};
  host.textReply={outcome:'completed',text:'sample'};
  try{await check('fingerprint');}finally{library.detector=original;}
  expect(host.calls.slice(-3)).toEqual(Array(3).fill(['A','fingerprint']));
  expect(account()).toMatchObject({quality:'healthy',observed_on:1,import_pending:0,rest_until:null});
  expect(cycle()).toMatchObject({phase:'healthy',failures:0});
  expect(db.query("SELECT reason FROM holds WHERE account_key='A'").all()).toEqual([]);
  expect(db.query("SELECT category,after_quality,action_status FROM history WHERE mode='fingerprint'").get())
    .toEqual({category:'pass',after_quality:'healthy',action_status:'confirmed'});
  host.textReply={outcome:'unknown',code:'incomplete_response'};
  clock.advance(due()-clock.now());await tick();
  expect(account()).toMatchObject({quality:'healthy',observed_on:1});
  expect(cycle()).toMatchObject({phase:'retry',failures:0});
  expect(due()).toBe(clock.now()+5*minute);
  expect(host.calls.slice(-2)).toEqual([['A','probe'],['A','candy']]);
  expect(host.writes).toEqual([['A',false],['A',true]]);
}));

test('首败立即停用，同桶失败只计一次，重启后单项通过解除观察',()=>fixture(async({host,clock,check,account,restart,db})=>{
  const observation=()=>db.query('SELECT * FROM quality_observations WHERE account_key=?').get('A');
  await check();
  host.probeReply={outcome:'fail'};
  await check();
  expect(account()).toMatchObject({observed_on:0,rest_until:null});
  expect(observation()?.failures).toBe(1);
  clock.advance(minute);
  await check();
  expect(observation()?.failures).toBe(1);
  await restart();
  expect(observation()?.failures).toBe(1);
  host.probeReply={outcome:'unknown',code:'request_timeout'};
  host.textReply={outcome:'unknown',code:'no_final'};
  await check('probe');
  expect(host.calls.slice(-2)).toEqual([['A','probe'],['A','candy']]);
  expect(observation()?.failures).toBe(1);
  host.probeReply={outcome:'pass'};
  await check('probe');
  expect(observation()).toBeNull();
  expect(account().observed_on).toBe(1);
},{observationFailureBuckets:2}));

test('观察期手动单项通过恢复满血',()=>fixture(async({host,check,db,account})=>{
  await check();
  host.probeReply={outcome:'fail'};
  await check();
  host.probeReply={outcome:'pass'};
  await check('probe');
  const latest=db.query("SELECT evidence_json FROM history WHERE mode='probe' ORDER BY rowid DESC LIMIT 1").get();
  expect(JSON.parse(latest.evidence_json)[0]).not.toHaveProperty('partial');
  expect(account()).toMatchObject({quality:'healthy',observed_on:1});
},{observationFailureBuckets:2}));

test('第二个独立失败桶只触发一次正式降智',()=>fixture(async({host,clock,check,account,cycle,db})=>{
  await check();
  host.probeReply={outcome:'fail'};
  await check();
  clock.advance(10*minute);
  await check();
  expect(db.query('SELECT * FROM quality_observations').all()).toEqual([]);
  expect(cycle()?.failures).toBe(1);
  expect(account()).toMatchObject({quality:'degraded',observed_on:0,rest_until:clock.now()+15*minute});
},{observationFailureBuckets:2}));

test('满血账号手动单项通过后，从完成时重算巡检',()=>fixture(async({host,clock,check,tick,cycle,due,account})=>{
  clock.advance(10*minute);await tick();
  const oldDue=due();
  expect(oldDue).toBe(clock.now()+10*minute);
  clock.advance(4*minute);
  const probe=host.probeOnce.bind(host);
  host.probeOnce=async(...args)=>{clock.advance(minute);return probe(...args);};
  await check('probe');
  host.probeOnce=probe;
  const finished=clock.now(),next=finished+10*minute;
  expect(cycle()).toMatchObject({phase:'healthy',failures:0,finished_at:finished});
  expect(account().quality).toBe('healthy');expect(due()).toBe(next);
  clock.advance(oldDue-clock.now());await tick();expect(host.calls).toHaveLength(3);
  clock.advance(next-clock.now());await tick();expect(host.calls).toHaveLength(5);
}));

test('短时恢复接受单项通过，取消旧排期',()=>fixture(async({host,clock,check,tick,cycle,due,account})=>{
  await check();expect(account().quality).toBe('healthy');
  clock.advance(minute);host.textReply={outcome:'completed',text:'18'};await check('candy');
  const failed=clock.now();
  expect(account()).toMatchObject({quality:'degraded',observed_on:0,rest_until:failed+15*minute});
  expect(cycle().failures).toBe(1);
  clock.advance(2*minute);await check('probe');
  host.textReply={outcome:'completed',text:'21'};
  expect(account()).toMatchObject({quality:'healthy',observed_on:1,rest_until:null});
  expect(cycle().failures).toBe(0);expect(due()).toBe(clock.now()+10*minute);
  expect(host.writes).toEqual([['A',false],['A',true]]);
  const count=host.calls.length;
  clock.advance(10*minute-1);await tick();expect(host.calls).toHaveLength(count);
  clock.advance(1);await tick();expect(host.calls).toHaveLength(count+2);
  clock.advance(2*minute);await tick();expect(host.calls).toHaveLength(count+2);
  host.probeReply={outcome:'fail'};await check('probe');expect(cycle().failures).toBe(1);
}));

for(const failedRounds of [1,2,4,5])test(`第 ${failedRounds} 档手动单项通过清零故障数，重启和改配置均使用新起点`,()=>fixture(async({host,clock,check,cycle,due,account,restart,save,db})=>{
  host.textReply={outcome:'completed',text:'18'};
  for(let round=0;round<failedRounds;round++){clock.advance(minute);await check('candy');}
  clock.advance(2*minute);await check('probe');
  const next=clock.now()+10*minute;
  expect(cycle().failures).toBe(0);expect(due()).toBe(next);
  expect(db.query("SELECT failed_at FROM recovery_checks WHERE account_key='A'").get()).toBeNull();
  await restart();expect(due()).toBe(next);
  save({restMinutes:20,secondRestMinutes:35,thirdRestMinutes:65,lastRestMinutes:95});
  expect(due()).toBe(next);
  expect(account()).toMatchObject({quality:'healthy',observed_on:1,rest_until:null});
}));

test('连续失败逐档延长，末档重复；清理历史、HTML 和重启不重置',()=>fixture(async({host,clock,check,cycle,due,account,restart,db,save})=>{
  host.textReply={outcome:'completed',text:'18'};
  for(const [index,minutes] of [15,30,60,90,90].entries()){
    clock.advance(minute);await check();
    expect(cycle().failures).toBe(index+1);expect(due()).toBe(clock.now()+minutes*minute);
    expect(account().rest_until).toBe(due());
  }
  const end=due();clock.advance(minute);await check('html');expect(due()).toBe(end);
  db.exec('DELETE FROM history');await restart();expect(cycle().failures).toBe(5);expect(due()).toBe(end);
  save({lastRestMinutes:120});expect(due()).toBe(end+30*minute);
}));

test('未知不升档，不缩短降智保护；按独立间隔重试',()=>fixture(async({host,clock,check,cycle,due,account,tick})=>{
  host.probeReply={outcome:'fail'};await check();const end=due();
  clock.advance(minute);host.probeReply={outcome:'unknown',code:'request_timeout'};
  host.textReply={outcome:'unknown'};await check('probe');
  expect(host.calls.slice(-2)).toEqual([['A','probe'],['A','candy']]);
  expect(cycle().failures).toBe(1);expect(due()).toBe(end);expect(account().observed_on).toBe(0);
  clock.advance(14*minute);await tick();expect(due()).toBe(clock.now()+5*minute);
  clock.advance(5*minute);host.probeReply={outcome:'pass'};await tick();expect(account().observed_on).toBe(1);
}));

test('重新登录前不反复检测，恢复后仅执行一轮',()=>fixture(async({host,clock,check,cycle,db,tick})=>{
  host.status.login='required';await check();
  expect(cycle().blocker).toBe('login');
  for(let index=0;index<3;index++){clock.advance(20*minute);await tick();}
  expect(db.query('SELECT count(*) AS total FROM history').get().total).toBe(1);
  host.status.login='ok';clock.advance(minute);await tick();await tick();
  expect(host.calls).toEqual([['A','probe'],['A','candy']]);expect(cycle().blocker).toBeNull();
}));

test('手动复测遇到限流不缩短已有冷却，等宿主恢复后只测一次',()=>fixture(async({host,clock,check,cycle,account,tick})=>{
  host.probeReply={outcome:'fail'};await check();const end=account().rest_until;
  clock.advance(minute);host.status.cooldown='active';host.status.until=clock.now()+minute;await check();
  expect(cycle()).toMatchObject({blocker:'limit',failures:1});expect(account().rest_until).toBe(end);
  host.status.cooldown='clear';host.probeReply={outcome:'pass'};clock.advance(2*minute);
  await tick();expect(host.calls).toEqual([['A','probe']]);
  clock.advance(end-clock.now());await tick();await tick();
  expect(host.calls).toEqual([['A','probe'],['A','probe'],['A','candy']]);expect(cycle().failures).toBe(0);expect(account().observed_on).toBe(1);
}));

test('已运行的自动组合和立即复测共用一次结果，完整通过后刷新巡检时间',()=>fixture(async({host,clock,engine,db,cycle,due})=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),probe=host.probeOnce.bind(host);
  host.probeOnce=async account=>{entered.resolve();await release.promise;return probe(account);};
  clock.advance(10*minute);engine.schedule(clock.now());engine.fillSlots();await entered.promise;
  try{
    const scheduled=db.query("SELECT job_id FROM jobs WHERE state='running'").get();
    const manual=engine.submit({source:'manual',mode:'quality',accountKey:'A',requestId:'join-auto'});
    expect(manual.jobIds).toEqual([scheduled.job_id]);clock.advance(2000);
  }finally{release.resolve();await Promise.all(engine.running);}
  expect(host.calls).toEqual([['A','probe'],['A','candy']]);expect(cycle().failures).toBe(0);
  expect(due()).toBe(clock.now()+10*minute);
}));

test('单项分组按该项判定，重启后保留未到期的满血巡检',()=>fixture(async({host,clock,check,due,account,restart,tick})=>{
  host.textReply={outcome:'completed',text:'18'};await check('candy');expect(account().observed_on).toBe(0);
  host.textReply={outcome:'completed',text:'21'};clock.advance(minute);await check('candy');
  expect(account().observed_on).toBe(1);const next=due();clock.advance(minute);await restart();
  expect(due()).toBe(next);clock.advance(next-clock.now());await tick();expect(host.calls).toHaveLength(3);
},{probe:false}));

for(const interrupted of ['restart','cancel'])test(`等待解除后恢复任务未执行就中止，仍可重新排期：${interrupted}`,()=>fixture(async({engine,db,host,clock,check,tick,cycle,restart,save,due})=>{
  host.status.login='required';await check();
  host.status.login='ok';clock.advance(minute);
  await reconcileDue(engine,clock.now());
  expect(db.query("SELECT count(*) AS total FROM jobs WHERE state='queued'").get().total).toBe(1);
  if(interrupted==='restart')await restart();
  else{save({ungroupedEnabled:false});save({ungroupedEnabled:true});}
  clock.advance(minute);await tick();await tick();
  expect(host.calls).toEqual([['A','probe'],['A','candy']]);
  expect(cycle()).toMatchObject({blocker:null,phase:'healthy'});
  expect(due()).toBe(clock.now()+10*minute);
}));

test('限流后复测无法判断，按未知间隔重试，不被限流轮询提前或阻塞',()=>fixture(async({host,clock,check,tick,due,account})=>{
  host.status.cooldown='active';await check();
  host.status.cooldown='clear';host.probeReply={outcome:'unknown',code:'request_timeout'};
  host.textReply={outcome:'unknown'};
  clock.advance(minute);await tick();
  expect(host.calls).toHaveLength(2);expect(due()).toBe(clock.now()+5*minute);
  host.probeReply={outcome:'pass'};clock.advance(minute);await tick();
  expect(host.calls).toHaveLength(2);
  clock.advance(4*minute);await tick();await tick();
  expect(host.calls).toHaveLength(4);expect(account().observed_on).toBe(1);
}));
