import {test,expect} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {appState,getAccount,getRule,getSettings,saveSettings,syncProviderRules} from '../src/db/catalog.mjs';
import {inAccountHours} from '../src/domain/account-schedule.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {userAction} from '../src/runtime/actions.mjs';
import {enqueue} from '../src/runtime/queue.mjs';
import {FakeClock,FakeHost} from './support/fakes.mjs';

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
    save({model:'gpt-test',effort:'medium',probe:false,candy:true,qualityMinutes:20,htmlAuto:false,timeZone:'Asia/Singapore',...patch});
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
  expect(()=>userAction(db,'C',true,getAccount(db,'C').intent_rev,'early-open',clock.now())).toThrow('import_quality_pending');
  expect(()=>engine.submit({source:'manual',mode:'candy',accountKey:'C',requestId:'early-check'})).toThrow('import_quality_pending');
  clock.advance(5*60000-1);await tick();expect(calls()).toEqual([]);
  clock.advance(1);await tick();await tick();
  expect(calls()).toEqual([['C','candy']]);
  expect(getAccount(db,'C')).toMatchObject({quality:'healthy',import_pending:0,observed_on:1});
  expect(host.writes.filter(([key])=>key==='C')).toEqual([['C',false],['C',true]]);
  expect(getRule(db,'C').next_quality).toBe(ready+20*60000);
}, {importCooldownMinutes:5,dynamicWindow}));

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
  expect(getAccount(db,'C')).toMatchObject({observed_on:0,import_pending:1});
  clock.advance(2*60000);host.textReply={outcome:'completed',text:'21'};await manual('quality');
  expect(getAccount(db,'C')).toMatchObject({quality:'healthy',observed_on:1,import_pending:0,rest_until:null});
  expect(getRule(db,'C').next_quality).toBe(clock.now()+30*60000);
  clock.advance(end-clock.now());await tick();
  expect(host.calls.filter(([key])=>key==='C').map(([,item])=>item)).toEqual(['probe','candy','probe','probe','candy']);
  expect(host.writes.filter(([key])=>key==='C')).toEqual([['C',false],['C',true]]);
},{importCooldownMinutes:5,probe:true,qualityMinutes:30,restMinutes:15}));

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
