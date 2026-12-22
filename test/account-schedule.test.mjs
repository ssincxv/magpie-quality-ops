import {test,expect} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {appState,getAccount,getRule,getSettings,saveSettings,syncProviderRules} from '../src/db/catalog.mjs';
import {detectionAllowed,inAccountHours} from '../src/domain/account-schedule.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {userAction} from '../src/runtime/actions.mjs';
import {enqueue} from '../src/runtime/queue.mjs';
import {FakeClock,FakeHost} from './support/fakes.mjs';

test('手动检测只绕过导入冷却，不绕过账号时段或隔离前的首检限制',()=>{
  const now=Date.UTC(2026,11,3,12),window={accountHoursEnabled:true,timeZone:'UTC',accountHoursStart:'11:00'};
  for(const open of [false,true])for(const override of [0,1])for(const pending of [0,1])for(const observed of [0,1,null]){
    const settings={...window,accountHoursEnd:open?'13:00':'12:00'};
    for(const ready of [null,now-1,now,now+1]){
      const account={schedule_override:override,import_pending:pending,observed_on:observed,import_ready_at:ready};
      const safe=Boolean((open || override) && (!pending || observed===0));
      expect(detectionAllowed(account,settings,now,true)).toBe(safe);
      expect(detectionAllowed(account,settings,now,false)).toBe(safe && (ready===null || ready<=now));
    }
  }
});

async function fixture(run,patch={}){
  const db=openStore(':memory:'),host=new FakeHost(),clock=new FakeClock();
  const engine=new Engine(db,host,{now:clock.now,syncProviderPool:syncProviderRules,render:async()=>null});
  const save=patch=>saveSettings(db,appState(db).config_rev,patch,clock.now());
  const tick=async()=>{await engine.tick();while(engine.running.size)await Promise.all(engine.running);};
  const add=async key=>{
    host.rows.push({...host.rows[0],accountKey:key,hostId:key,label:`ChatGPT ${key}`,pin:`codex/${key}`});
    await engine.reload();
  };
  try{
    save({model:'gpt-test',effort:'medium',probe:false,candy:true,qualityMinutes:20,htmlAuto:false,timeZone:'Asia/Singapore',observationFailureBuckets:1,...patch});
    await engine.reload();await run({db,host,clock,engine,save,tick,add});
  }finally{await engine.stop();db.close();}
}

for(const dynamicWindow of [false,true])test(`新导入账号先禁用，冷却后通过检测才启用：动态检测 ${dynamicWindow}`,()=>fixture(async({db,host,clock,tick,add,engine})=>{
  await add('C');
  const ready=clock.now()+5*60000;
  expect(getAccount(db,'A').import_ready_at).toBeNull();
  expect(getAccount(db,'C').import_ready_at).toBe(ready);
  expect(getRule(db,'C').next_quality).toBe(ready);
  const calls=()=>host.calls.filter(([key])=>key==='C');
  await tick();
  expect(getAccount(db,'C')).toMatchObject({observed_on:0,import_pending:1});
  expect(host.writes).toContainEqual(['C',false]);
  clock.advance(5*60000-1);await tick();expect(calls()).toEqual([]);
  clock.advance(1);await tick();await tick();
  expect(calls()).toEqual([['C','candy']]);
  expect(getAccount(db,'C')).toMatchObject({quality:'healthy',import_pending:0,observed_on:1});
  expect(host.writes.filter(([key])=>key==='C')).toEqual([['C',false],['C',true]]);
  expect(getRule(db,'C').next_quality).toBe(ready+20*60000);
}, {importCooldownMinutes:5,dynamicWindow}));

for(const dynamicWindow of [false,true])for(const passes of [false,true])test(`首检前手动启用只改变路由：动态 ${dynamicWindow}，首检通过 ${passes}`,()=>fixture(async({db,host,clock,tick,add})=>{
  await add('C');await tick();
  const account=getAccount(db,'C');
  expect(account.observed_on).toBe(0);
  userAction(db,'C',true,account.intent_rev,'early-open',clock.now());
  await tick();await tick();
  expect(getAccount(db,'C')).toMatchObject({quality:'pending',observed_on:1,import_pending:0,import_ready_at:account.import_ready_at});
  expect(getRule(db,'C').next_quality).toBe(account.import_ready_at);
  clock.advance(5*60000-1);await tick();
  expect(host.calls.filter(([key])=>key==='C')).toEqual([]);
  host.textReply={outcome:'completed',text:passes?'21':'18'};
  clock.advance(1);await tick();await tick();
  expect(host.calls.filter(([key])=>key==='C')).toEqual([['C','candy']]);
  expect(getAccount(db,'C')).toMatchObject({quality:passes?'healthy':'degraded',observed_on:passes?1:0});
},{importCooldownMinutes:5,dynamicWindow}));

for(const dynamicWindow of [false,true])test(`导入冷却中完整通过后按满血周期巡检：动态 ${dynamicWindow}`,()=>fixture(async({db,host,clock,tick,add,engine})=>{
  await add('C');
  const ready=getAccount(db,'C').import_ready_at;
  const calls=()=>host.calls.filter(([key])=>key==='C').map(([,item])=>item);
  const run=command=>engine.submit({requestId:crypto.randomUUID(),...command});
  const probeOnce=host.probeOnce.bind(host);
  const routingDuringProbe=[];
  host.probeOnce=account=>{
    if(account.accountKey==='C')routingDuringProbe.push(getAccount(db,'C').observed_on);
    return probeOnce(account);
  };
  run({source:'manual',mode:'probe',accountKey:'C'});
  await tick();await tick();
  expect(calls()).toEqual(['probe']);
  expect(routingDuringProbe).toEqual([0]);
  expect(getAccount(db,'C')).toMatchObject({quality:'pending',observed_on:0,import_pending:1,import_ready_at:null});
  expect(getRule(db,'C').next_quality).toBe(clock.now()+20*60000);
  host.textReply={outcome:'completed',text:'18'};
  run({source:'batch',mode:'quality',accountKeys:['C']});
  await tick();
  expect(getAccount(db,'C')).toMatchObject({quality:'degraded',observed_on:0,rest_until:clock.now()+20*60000});
  expect(getRule(db,'C').next_quality).toBe(clock.now()+20*60000);
  expect(getAccount(db,'C').import_ready_at).toBeNull();
  host.textReply={outcome:'completed',text:'21'};
  run({source:'batch',mode:'quality',accountKeys:['C']});
  await tick();await tick();
  expect(getAccount(db,'C')).toMatchObject({quality:'healthy',observed_on:1,import_pending:0,import_ready_at:null,rest_until:null});
  expect(getRule(db,'C').next_quality).toBe(clock.now()+20*60000);
  host.recentConversationAccounts=async()=>new Map([['active',{key:'C',last:clock.now(),inflight:1}]]);
  clock.advance(20*60000-1);await tick();
  expect(calls()).toEqual(['probe','probe','candy','probe','candy']);
  clock.advance(1);await tick();await tick();
  expect(calls()).toEqual(['probe','probe','candy','probe','candy','probe','candy']);
}, {importCooldownMinutes:60,probe:true,dynamicWindow}));

for(const elapsed of [1,7])test(`单项首检通过后第 ${elapsed} 分钟重启，修复旧版残留冷却`,()=>fixture(async({db,host,clock,engine,add,tick,save})=>{
  await add('C');await add('D');await tick();
  const ready=getAccount(db,'C').import_ready_at;
  clock.advance(120000);
  engine.submit({source:'manual',mode:'candy',accountKey:'C',requestId:'early-pass'});
  await tick();await tick();
  const finished=clock.now();
  expect(getRule(db,'C').next_quality).toBe(finished+300000);
  save({qualityMinutes:6});
  expect(getRule(db,'C').next_quality).toBe(finished+360000);
  await engine.stop();
  db.query("UPDATE accounts SET import_ready_at=? WHERE account_key='C'").run(ready);
  db.query("UPDATE rules SET next_quality=? WHERE account_key='C'").run(ready);
  clock.advance(elapsed*60000);
  const restarted=new Engine(db,host,{now:clock.now,syncProviderPool:syncProviderRules});
  try{
    expect(getAccount(db,'C').import_ready_at).toBeNull();
    expect(getRule(db,'C').next_quality).toBe(Math.max(clock.now(),finished+360000));
    expect(getAccount(db,'D').import_ready_at).toBe(ready);
  }finally{await restarted.stop();}
},{qualityMinutes:5,importCooldownMinutes:60}));

for(const dynamicWindow of [false,true])test('导入期间手动失败进入观察后按观察时间复测 '+dynamicWindow,()=>fixture(async({db,host,clock,tick,add,engine})=>{
  await add('C');await tick();
  host.textReply={outcome:'completed',text:'18'};
  engine.submit({source:'manual',mode:'candy',accountKey:'C',requestId:'early-observation'});
  await tick();await tick();
  expect(getAccount(db,'C')).toMatchObject({observed_on:0,import_pending:0});
  expect(db.query("SELECT next_at FROM quality_observations WHERE account_key='C'").get().next_at).toBe(clock.now()+60000);
  host.textReply={outcome:'completed',text:'21'};
  clock.advance(59999);await tick();
  expect(host.calls.filter(([key])=>key==='C')).toHaveLength(1);
  clock.advance(1);await tick();await tick();
  expect(host.calls.filter(([key])=>key==='C')).toHaveLength(2);
  expect(getAccount(db,'C')).toMatchObject({quality:'healthy',observed_on:1,import_pending:0});
},{dynamicWindow,importCooldownMinutes:60,observationMinutes:1,observationFailureBuckets:2}));

test('导入冷却改为零立刻重排旧账号，保留降智静置',()=>fixture(async({db,host,clock,tick,add,engine,save})=>{
  await add('C');await add('D');await tick();
  host.textReply={outcome:'completed',text:'18'};
  engine.submit({source:'manual',mode:'candy',accountKey:'D',requestId:'manual-fail'});
  await tick();
  const rest=getAccount(db,'D').rest_until;
  clock.advance(60000);save({importCooldownMinutes:0});
  expect(getAccount(db,'C').import_ready_at).toBe(clock.now());
  expect(getRule(db,'C').next_quality).toBe(clock.now());
  expect(getRule(db,'D').next_quality).toBe(rest);
  host.textReply={outcome:'completed',text:'21'};
  await tick();await tick();
  expect(host.calls).toEqual([['D','candy'],['C','candy']]);
  expect(getAccount(db,'C')).toMatchObject({quality:'healthy',observed_on:1});
  expect(getAccount(db,'D')).toMatchObject({quality:'degraded',observed_on:0});
},{importCooldownMinutes:120}));

test('巡检暂停时先启用新账号再手测失败仍停用',()=>fixture(async({db,clock,tick,add,host,engine})=>{
  await add('C');await tick();
  userAction(db,'C',true,getAccount(db,'C').intent_rev,'open-before-check',clock.now());
  await tick();
  expect(getAccount(db,'C').observed_on).toBe(1);
  host.probeReply={outcome:'fail'};
  engine.submit({source:'manual',mode:'probe',accountKey:'C',requestId:'failed-after-open'});
  await tick();await tick();
  expect(getAccount(db,'C')).toMatchObject({quality:'degraded',observed_on:0,import_ready_at:null});
},{enabled:false,probe:true,importCooldownMinutes:60}));

test('自动检测暂停时，手动检测仍可完成新账号首检',()=>fixture(async({db,host,tick,add,engine})=>{
  await add('C');await tick();
  host.probeReply={outcome:'fail'};
  engine.submit({source:'manual',mode:'probe',accountKey:'C',requestId:'paused-probe'});
  await tick();await tick();
  expect(getAccount(db,'C')).toMatchObject({quality:'degraded',observed_on:0,import_pending:0,import_ready_at:null});
  host.probeReply={outcome:'pass'};
  engine.submit({source:'batch',mode:'quality',accountKeys:['C'],requestId:'paused-batch'});
  await tick();await tick();
  expect(host.calls).toEqual([['C','probe'],['C','probe'],['C','candy']]);
  expect(getAccount(db,'C')).toMatchObject({quality:'healthy',observed_on:1,import_pending:0});
  expect(appState(db).paused).toBe(1);
},{enabled:false,probe:true,importCooldownMinutes:60}));

test('0 分钟冷却立即首次检测，降智后沿用静置规则',()=>fixture(async({db,host,clock,tick,add})=>{
  await add('C');host.textReply={outcome:'completed',text:'18'};
  expect(getRule(db,'C').next_quality).toBe(clock.now());
  await tick();await tick();
  expect(host.calls).toEqual([['C','candy']]);
  expect(getAccount(db,'C')).toMatchObject({quality:'degraded',observed_on:0,import_pending:1,rest_until:clock.now()+30*60000});
},{importCooldownMinutes:0,restMinutes:30}));

test('新账号首次降智后，手动单项通过不放行，整组通过从完成时间重算巡检',()=>fixture(async({db,host,clock,tick,add,engine})=>{
  await add('C');await tick();
  const manual=async mode=>{
    engine.submit({source:'manual',mode,accountKey:'C',requestId:crypto.randomUUID()});
    await tick();await tick();
  };
  host.textReply={outcome:'completed',text:'18'};
  clock.advance(5*60000);await tick();await tick();
  const end=clock.now()+15*60000;
  expect(getAccount(db,'C')).toMatchObject({quality:'degraded',observed_on:0,import_pending:1,rest_until:end});
  clock.advance(60000);await manual('probe');
  expect(getRule(db,'C').next_quality).toBe(end);
  expect(getAccount(db,'C')).toMatchObject({observed_on:0,import_pending:0,quality:'degraded'});
  clock.advance(2*60000);host.textReply={outcome:'completed',text:'21'};await manual('quality');
  expect(getAccount(db,'C')).toMatchObject({quality:'healthy',observed_on:1,import_pending:0,rest_until:null});
  expect(getRule(db,'C').next_quality).toBe(clock.now()+30*60000);
  clock.advance(end-clock.now());await tick();
  expect(host.calls.filter(([key])=>key==='C').map(([,item])=>item)).toEqual(['probe','candy','probe','probe','candy']);
  expect(host.writes.filter(([key])=>key==='C')).toEqual([['C',false],['C',true]]);
},{importCooldownMinutes:5,probe:true,qualityMinutes:30,restMinutes:15}));

for(const method of ['手动单测','手动启用后测试'])test('新账号'+method+'完整通过后提前结束等待并恢复调度',()=>fixture(async({db,host,clock,tick,add,engine})=>{
  await add('C');await tick();
  if(method==='手动启用后测试'){
    userAction(db,'C',true,getAccount(db,'C').intent_rev,'enable',clock.now());
    await tick();
    expect(getAccount(db,'C')).toMatchObject({quality:'pending',observed_on:1});
  }
  engine.submit({source:'manual',mode:'candy',accountKey:'C',requestId:'manual-first'});
  await tick();await tick();
  expect(getAccount(db,'C')).toMatchObject({quality:'healthy',import_pending:0,observed_on:1});
  expect(getRule(db,'C').next_quality).toBe(clock.now()+20*60000);
  host.textReply={outcome:'completed',text:'18'};
  engine.submit({source:'manual',mode:'candy',accountKey:'C',requestId:'manual-second'});
  await tick();await tick();
  expect(getAccount(db,'C')).toMatchObject({quality:'degraded',import_pending:0,observed_on:0});
},{importCooldownMinutes:60}));

test('新账号手动失败提前结束等待并归为降智，不自动启用',()=>fixture(async({db,host,clock,tick,add,engine})=>{
  await add('C');await tick();
  host.probeReply={outcome:'fail'};
  engine.submit({source:'manual',mode:'probe',accountKey:'C',requestId:'failed-probe'});
  await tick();
  expect(getAccount(db,'C')).toMatchObject({quality:'degraded',import_pending:0,import_ready_at:null,observed_on:0});
  expect(getRule(db,'C').next_quality).toBe(clock.now()+20*60000);
  host.probeReply={outcome:'pass'};host.textReply={outcome:'completed',text:'21'};
  clock.advance(60000);
  engine.submit({source:'manual',mode:'quality',accountKey:'C',requestId:'passed-quality'});
  await tick();await tick();
  expect(getAccount(db,'C')).toMatchObject({import_pending:0,import_ready_at:null,observed_on:1,quality:'healthy'});
  expect(getRule(db,'C').next_quality).toBe(clock.now()+20*60000);
},{importCooldownMinutes:60,probe:true}));

for(const mode of ['probe','html','candy'])test('新账号只测 '+mode+' 不给调度，其它检测方法不代替质量首检',()=>fixture(async({db,host,clock,tick,add,engine})=>{
  await add('C');await tick();
  engine.render=async()=>null;
  host.textReply={outcome:'completed',text:mode==='html'?'<html></html>':'21'};
  engine.submit({source:'manual',mode,accountKey:'C',requestId:'manual-only'});
  await tick();
  if(mode==='html'){
    expect(getAccount(db,'C')).toMatchObject({import_pending:1,observed_on:0});
    expect(getRule(db,'C').next_quality).toBe(getAccount(db,'C').import_ready_at);
  }else{
    expect(getAccount(db,'C')).toMatchObject({quality:'pending',import_pending:1,import_ready_at:null,observed_on:0});
    expect(getRule(db,'C').next_quality).toBe(clock.now()+20*60000);
    clock.advance(61000);await tick();await tick();await tick();
    expect(getAccount(db,'C').observed_on).toBe(0);
  }
},{importCooldownMinutes:60,probe:true,dynamicWindow:false}));

for(const dynamicWindow of [true,false])test('升级后旧版手测账号按测试时间接续巡检 '+dynamicWindow,()=>fixture(async({db,host,clock,tick,add,engine})=>{
  for(const key of ['C','D','E'])await add(key);
  await tick();await tick();
  const ready=getAccount(db,'E').import_ready_at;
  for(const key of ['C','D']){
    host.probeReply={outcome:key==='C'?'pass':'fail'};
    engine.submit({source:'manual',mode:'probe',accountKey:key,requestId:'legacy-'+key});
    await tick();await tick();
  }
  await engine.stop();
  db.exec("DELETE FROM quality_cycles WHERE account_key='C'; UPDATE accounts SET import_pending=1 WHERE account_key IN ('C','D')");
  db.query("UPDATE accounts SET import_ready_at=? WHERE account_key='C'").run(ready);
  const next=new Engine(db,host,{now:clock.now,syncProviderPool:syncProviderRules});
  try{
    expect(getAccount(db,'C')).toMatchObject({observed_on:0,import_ready_at:null,import_pending:1});
    expect(getRule(db,'C').next_quality).toBe(clock.now()+20*60000);
    expect(getAccount(db,'D')).toMatchObject({observed_on:0,import_pending:0,quality:'degraded'});
    expect(getAccount(db,'E').import_ready_at).toBe(ready);
    host.probeReply={outcome:'pass'};
    clock.advance(20*60000);
    await next.tick();
    while(next.running.size)await Promise.all(next.running);
    await next.tick();
    expect(getAccount(db,'C')).toMatchObject({quality:'healthy',observed_on:1,import_pending:0});
    expect(getAccount(db,'E').observed_on).toBe(0);
  }finally{await next.stop()}
},{importCooldownMinutes:60,probe:true,dynamicWindow,coldStartCount:3}));

test('HTML 完成与无法判断的质量结果均不放行新账号',()=>fixture(async({db,host,tick,add,engine})=>{
  await add('C');
  host.textReply={outcome:'unknown',code:'request_timeout'};
  await tick();await tick();
  expect(getAccount(db,'C')).toMatchObject({quality:'pending',observed_on:0,import_pending:1});
  host.textReply={outcome:'completed',text:'<p>test</p>'};
  engine.submit({source:'manual',mode:'html',accountKey:'C',requestId:'new-account-html'});
  await tick();await tick();
  expect(host.calls.filter(([key])=>key==='C')).toEqual([['C','candy'],['C','html']]);
  expect(host.writes.filter(([key])=>key==='C')).toEqual([['C',false]]);
  expect(getAccount(db,'C')).toMatchObject({observed_on:0,import_pending:1});
}));

test('启用时段边界暂停所有检测，只恢复时段停用的账号，手动启用可例外',()=>fixture(async({db,host,clock,engine,save,tick})=>{
  host.rows[1].observedOn=false;await engine.reload();
  clock.advance(60*60000);
  const automatic=enqueue(db,{key:'A',source:'scheduled',mode:'quality',dedupe:'hours-test'},clock.now());
  await tick();
  expect(host.calls).toEqual([]);
  expect(host.writes).toEqual([['A',false]]);
  expect(getAccount(db,'A')).toMatchObject({observed_on:0,schedule_suspended:1});
  expect(getAccount(db,'B').schedule_suspended).toBe(0);
  expect(db.query('SELECT state FROM jobs WHERE job_id=?').get(automatic).state).toBe('queued');
  expect(()=>engine.submit({source:'manual',mode:'html',accountKey:'A',requestId:'closed-html'})).toThrow('outside_account_hours');
  userAction(db,'A',true,getAccount(db,'A').intent_rev,'open-outside-hours',clock.now());
  await tick();expect(getAccount(db,'A')).toMatchObject({observed_on:1,schedule_override:1,schedule_suspended:0});
  engine.submit({source:'manual',mode:'candy',accountKey:'A',requestId:'test-manual-override'});
  await tick();expect(host.calls).toEqual([['A','candy']]);
  clock.advance(23*60*60000);await tick();
  expect(getAccount(db,'A').schedule_override).toBe(0);
  clock.advance(60*60000);await tick();expect(host.rows[0].observedOn).toBe(false);
  save({accountHoursEnabled:false});await tick();
  expect(host.rows.map(row=>row.observedOn)).toEqual([true,false]);
}, {accountHoursEnabled:true,accountHoursStart:'08:00',accountHoursEnd:'09:00',qualityMinutes:1440}));

test('启用时间使用设置时区，跨午夜且结束时间不包含在时段内',()=>{
  const db=openStore(':memory:');
  try{
    const settings=saveSettings(db,1,{accountHoursEnabled:true,accountHoursStart:'22:00',accountHoursEnd:'06:00',timeZone:'Asia/Singapore'}).settings;
    for(const [time,open] of [['13:59',false],['14:00',true],['21:59',true],['22:00',false]]){
      expect(inAccountHours(settings,Date.parse(`2026-12-12T${time}:00Z`))).toBe(open);
    }
    expect(inAccountHours({...getSettings(db),accountHoursEnd:'22:00'},Date.UTC(2026,11,12))).toBe(true);
  }finally{db.close();}
});
