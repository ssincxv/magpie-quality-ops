import { test, expect } from 'bun:test';
import { openStore } from '../src/db/open.mjs';
import { saveSettings, selectAccounts, getAccount, getRule } from '../src/db/catalog.mjs';
import { Engine } from '../src/runtime/engine.mjs';
import { claim, enqueue, reserveAttempt } from '../src/runtime/queue.mjs';
import { userAction } from '../src/runtime/actions.mjs';
import { listHistory, hideBatch, undoBatch, clearKind, listPictures } from '../src/db/records.mjs';
import { FakeHost, FakeClock } from './support/fakes.mjs';
import {MagpieHost} from '../src/host/magpie.mjs';
import {readProgress} from '../src/db/progress.mjs';
import {accountPlan,changeGroup,qualityAccountKeys} from '../src/db/groups.mjs';

test('修改静置时长按原起点重算，静置引起的排期同步更新',async()=>{
  const {db,engine,host,clock,run}=await fixture();
  try{
    host.textReply={outcome:'completed',text:'18'};
    await run();
    const start=clock.now(),minute=60000,oldEnd=start+20*minute;
    expect(getAccount(db,'A').rest_until).toBe(oldEnd);
    db.query("UPDATE rules SET next_quality=? WHERE account_key='A'").run(oldEnd);
    db.query("UPDATE accounts SET limit_check_at=? WHERE account_key='A'").run(oldEnd);
    db.query("UPDATE accounts SET rest_until=? WHERE account_key='B'").run(start-minute);
    clock.advance(8*minute);
    saveSettings(db,3,{restMinutes:60},clock.now());
    expect(getAccount(db,'A')).toMatchObject({rest_until:start+60*minute,limit_check_at:start+60*minute});
    expect(getRule(db,'A').next_quality).toBe(start+60*minute);
    expect(getAccount(db,'B').rest_until).toBe(start-minute);
    expect(db.query("SELECT failed_at FROM recovery_checks WHERE account_key='A'").get().failed_at).toBe(start);
    saveSettings(db,4,{restMinutes:5},clock.now());
    expect(getAccount(db,'A').rest_until).toBe(start+5*minute);
    expect(getRule(db,'A').next_quality).toBe(start+5*minute);
  }finally{await engine.stop();db.close();}
});

test('账号选择的集合差、规则修订、去重和冲突回滚与参考模型一致',async()=>{
  const db=openStore(':memory:'),engine=new Engine(db,new FakeHost());
  try{
    const catalog=await engine.reload();
    const expected=new Map();
    const rows=()=>db.query('SELECT account_key AS key,selected,rule_rev AS rev FROM rules ORDER BY account_key').all();
    let revision=1;
    for(const previous of [0,1,2,3])for(const next of [0,1,2,3])for(const mask of [previous,next]){
      const keys=['B','A'].filter((_,index)=>mask & (1<<index));
      const before=rows();
      expect(()=>selectAccounts(db,revision-1,keys,catalog)).toThrow('revision_conflict');
      expect(()=>selectAccounts(db,revision,[...keys,'missing'],catalog)).toThrow('invalid_selection');
      expect(rows()).toEqual(before);
      const result=selectAccounts(db,revision,keys.concat(keys),catalog);
      expect(result.selectedKeys).toEqual(keys);
      expect(result.configRev).toBe(++revision);
      for(const key of ['A','B']){
        const prior=expected.get(key),selected=Number(keys.includes(key));
        if(prior || selected)expected.set(key,{key,selected,rev:prior?prior.rev+Number(prior.selected!==selected):1});
      }
      expect(rows()).toEqual([...expected.values()].sort((left,right)=>left.key.localeCompare(right.key)));
    }
  }finally{await engine.stop();db.close()}
});

test('批量提交按首次出现顺序去重，失败整体回滚，同请求复用首次结果',async()=>{
  for(const mode of ['html','quality'])for(let mask=0;mask<16;mask++){
    const db=openStore(':memory:'),engine=new Engine(db,new FakeHost());
    try{
      const catalog=await engine.reload();
      selectAccounts(db,1,['A','B'],catalog,engine.now());
      const accountKeys=Array.from({length:4},(_,index)=>mask & (1<<index)?'B':'A');
      const command={source:'batch',mode,requestId:'submit',accountKeys};
      for(const invalid of [[],['A','missing'],['B',null],['A',2]]){
        expect(()=>engine.submit({...command,accountKeys:invalid})).toThrow('invalid_selection');
        expect(db.query('SELECT count(*) AS count FROM jobs').get().count).toBe(0);
        expect(db.query('SELECT count(*) AS count FROM commands').get().count).toBe(0);
      }
      const reply=engine.submit(command);
      expect(engine.submit(command)).toEqual(reply);
      const rows=db.query('SELECT job_id,account_key,options_json FROM jobs ORDER BY rowid').all();
      expect(rows.map(row=>row.account_key)).toEqual([...new Set(accountKeys)]);
      expect(rows.map(row=>row.job_id)).toEqual(reply.jobIds);
      for(const row of rows)expect(JSON.parse(row.options_json)).toMatchObject({model:'gpt-test',effort:'medium'});
      expect(()=>engine.submit({...command,accountKeys:['B']})).toThrow('request_conflict');
    }finally{await engine.stop();db.close()}
  }
});

test('订阅采用同账号最新有档位的额度读数，缺失或迟到的读数不覆盖它',async()=>{
  const db=openStore(':memory:');
  const engine=new Engine(db,new FakeHost());
  const update=(key,plan,readAt)=>engine.updateAccountStatus(key,{quota:{report:{plan,readAt}}})?.plan;
  try {
    expect(update('A','free',20)).toBe('free');
    expect(update('A','plus',10)).toBe('free');
    expect(update('A',null,30)).toBe('free');
    expect(update('B',null,30)).toBeUndefined();
    expect(update('A','plus',40)).toBe('plus');
  } finally {await engine.stop();db.close();}
});

test('临时缺少额度读数不会把重置卡状态抹掉，退出登录会清掉卡片读数',async()=>{
  const db=openStore(':memory:');
  const engine=new Engine(db,new FakeHost());
  const count=()=>engine.statusByKey.get('A').resetCredits?.count;
  try{
    engine.updateAccountStatus('A',{quota:{report:{readAt:20,resets:{count:0}}}});
    engine.updateAccountStatus('A',{quota:{five:{state:'unknown'}}});
    expect(count()).toBe(0);
    engine.updateAccountStatus('A',{quota:{report:{readAt:10,resets:{count:2}}}});
    expect(count()).toBe(0);
    engine.updateAccountStatus('A',{quota:{report:{readAt:30,resets:{count:1}}}});
    expect(count()).toBe(1);
    engine.updateAccountStatus('A',{login:'required'});
    expect(count()).toBeUndefined();
  }finally{await engine.stop();db.close();}
});

const freeProfile={model:'small',effort:'low',probe:false,candy:true,fingerprint:false};

for(const midRun of [false,true])test('套餐切换不使用旧结果或模型 '+(midRun?'运行中':'排队中'),async()=>{
  const {db,engine,host,clock,drain}=await fixture();
  try{
    const account=host.rows[0],models=[];
    account.plan='Plus';
    account.models.push({id:'small',levels:['low']});
    await engine.reload();
    const settings=saveSettings(db,3,{planProfiles:{free:freeProfile}},clock.now()).settings;
    const group=changeGroup(db,{expectedRev:4,action:'create',name:'mixed',probe:false,candy:false},settings,clock.now()).groups[0];
    changeGroup(db,{expectedRev:5,action:'assign',id:group.id,accountKeys:['A']},settings,clock.now());
    expect(qualityAccountKeys(db,settings).has('A')).toBe(false);
    host.runPinned=async(row,plan)=>{
      models.push(plan.model);
      account.plan='Free';
      return {outcome:'completed',text:plan.model==='small'?'21':'18'};
    };
    engine.submit({source:'manual',mode:'candy',accountKey:'A',requestId:crypto.randomUUID()});
    if(!midRun)account.plan=' Free ';
    await drain();
    await Promise.all(engine.running);
    expect(models).toEqual(midRun?['gpt-test','small']:['small']);
    expect(getAccount(db,'A').quality).toBe('healthy');
    expect(db.query('SELECT * FROM holds').all()).toEqual([]);
    expect(host.writes).toEqual([]);
    expect(listHistory(db,{}).items[0]).toMatchObject({model:'small',effort:'low',plan:'Free'});
    expect(qualityAccountKeys(db,settings).has('A')).toBe(true);
    expect(accountPlan(db,'A',settings)).toMatchObject({...freeProfile,previousPlan:'Plus',profileSource:'globalPlan'});
    changeGroup(db,{expectedRev:6,action:'update',id:group.id,name:'mixed',enabled:false,planProfiles:{free:{...freeProfile,model:'group-test'}}},settings,clock.now());
    expect(accountPlan(db,'A',settings)).toMatchObject({model:'group-test',autoEnabled:false,profileSource:'groupPlan'});
    expect(qualityAccountKeys(db,settings).has('A')).toBe(false);
    account.plan=null;
    await engine.reload();
    expect(accountPlan(db,'A',settings)).toMatchObject({model:'group-test',planPending:true});
    account.plan='Pro 100';
    await engine.reload();
    expect(accountPlan(db,'A',settings)).toMatchObject({model:'gpt-test',profileSource:'group',previousPlan:'Free'});
    expect(()=>saveSettings(db,7,{planProfiles:{pro100:{...freeProfile,enabled:true}}})).toThrow();
  }finally{await engine.stop();db.close();}
});

test('套餐冲突主动刷新模型和额度，不可用模型不降级或误判',async()=>{
  const {db,engine,host,clock,run}=await fixture();
  try{
    const settings=saveSettings(db,3,{planProfiles:{free:freeProfile},customModels:['small']},clock.now()).settings;
    host.rows[0].plan='Free';
    let refreshed=0;
    const quota=plan=>({...host.status.quota,report:{readAt:clock.now(),plan,windows:[]}});
    host.quotaSnapshot=async()=>new Map([['A',{quota:quota('Plus')}]]);
    host.refreshAccountQuota=async()=>{refreshed++;clock.advance(1);return quota('Free');};
    db.exec("UPDATE accounts SET quality='healthy' WHERE account_key='A'");
    await run('quality');
    expect(refreshed).toBe(1);
    engine.updateAccountStatus('A',{quota:quota('Plus')},true);
    expect(accountPlan(db,'A',settings)).toMatchObject({subscriptionPlan:'Free',planPending:true});
    clock.advance(1);
    engine.updateAccountStatus('A',{quota:quota('Free')},true);
    expect(accountPlan(db,'A',settings)).toMatchObject({subscriptionPlan:'Free',planPending:false});
    expect(host.calls).toEqual([]);
    expect(getAccount(db,'A').quality).toBe('healthy');
    expect(listHistory(db).items[0].evidence[0].code).toBe('model_unavailable');
    host.status.quota=quota('Free');
    host.rows[0].models.push({id:'small',levels:['low']});
    await run('quality');
    expect(host.calls).toEqual([['A','candy']]);
  }finally{await engine.stop();db.close();}
});

test('套餐模型在网关下架时，手动门票不隔离原满血账号',async()=>{
  const {db,engine,host,clock,run}=await fixture();
  try{
    host.rows[0].plan='Free';
    host.rows[0].models.push({id:'small',levels:['low']});
    saveSettings(db,3,{planProfiles:{free:{...freeProfile,probe:true,candy:false}}},clock.now());
    db.exec("UPDATE accounts SET quality='healthy' WHERE account_key='A'");
    host.probeReply={outcome:'model_unavailable',code:'model_unavailable'};
    await run('probe');
    expect(getAccount(db,'A').quality).toBe('healthy');
    expect(host.calls).toEqual([['A','probe']]);
    expect(host.writes).toEqual([]);
    expect(listHistory(db).items[0].evidence[0].code).toBe('model_unavailable');
  }finally{await engine.stop();db.close();}
});

test('只有资格复核读到 Free 时先刷新冲突和模型，再发送套餐请求',async()=>{
  const {db,engine,host,clock,run}=await fixture();
  try{
    const account=host.rows[0],calls=[];
    account.plan='Plus';
    await engine.reload();
    saveSettings(db,3,{planProfiles:{free:freeProfile}},clock.now());
    host.status.quota.report={readAt:clock.now(),plan:'Free',windows:[]};
    host.refreshAccountQuota=async()=>{
      calls.push('refresh');
      account.models.push({id:'small',levels:['low']});
      return host.status.quota;
    };
    host.runPinned=async(row,plan)=>{calls.push(plan.model);return host.textReply;};
    await run('candy');
    expect(calls).toEqual(['refresh','small']);
    expect(listHistory(db).items[0]).toMatchObject({model:'small',plan:'Free',category:'pass'});
  }finally{await engine.stop();db.close();}
});

async function fixture() {
  const db=openStore(':memory:');
  const host=new FakeHost(), clock=new FakeClock();
  const engine=new Engine(db,host,{now:clock.now});
  const rows=await engine.reload();
  saveSettings(db,1,{model:'gpt-test',effort:'medium',observationFailureBuckets:1});
  selectAccounts(db,2,['A'],rows,clock.now());
  async function drain() {
    await engine.tick();
    await Promise.all(engine.running);
    await engine.tick();
  }
  async function run(mode='candy',key='A',source='manual') {
    const requestId=crypto.randomUUID();
    const command={requestId,source,accountKey:key,mode};
    const pending=engine.submit(command);
    expect(engine.submit(command)).toEqual(pending);
    await drain();
    const job=db.query('SELECT * FROM jobs WHERE job_id=?').get(pending.jobIds[0]);
    expect(job.state).toBe('done');
    return job;
  }
  return {db,host,clock,engine,run,drain};
}

test('限流复测在静置结束并通过最新宿主检查前不进入队列',async()=>{
  const {db,host,clock,engine,drain}=await fixture();
  try{
    const start=clock.now(),restEnd=start+90000;
    saveSettings(db,3,{detectionConcurrency:1},start);
    db.query("UPDATE accounts SET rest_until=?,limit_check_at=? WHERE account_key='A'").run(restEnd,start);
    db.query("UPDATE rules SET next_quality=? WHERE account_key='A'").run(restEnd);
    db.query("INSERT INTO holds VALUES ('A','limit',?,?),('A','quality',?,?)").run(getRule(db,'A').rule_id,start,getRule(db,'A').rule_id,start);
    const history=()=>listHistory(db,{pending:true,now:clock.now()});
    await drain();
    expect(db.query('SELECT count(*) AS count FROM jobs').get().count).toBe(0);
    expect(readProgress(db,null)).toMatchObject({queued:0,running:0,total:0});
    expect(history()).toMatchObject({pendingTotal:0,waitingRechecks:[{account_key:'A',resting:true,run_at:restEnd}],total:0});

    engine.submit({source:'manual',mode:'probe',accountKey:'B',requestId:'unblocked'});
    await drain();
    expect(host.calls).toEqual([['B','probe']]);
    expect(history()).toMatchObject({pendingTotal:0,waitingRecheckTotal:1,total:1});

    const healthy=host.status;
    const blockers=[{...healthy,login:'required'},{...healthy,quota:{...healthy.quota,five:{state:'full'}}},
      {...healthy,cooldown:'active',until:restEnd+180000},{...healthy,providerOn:false}];
    clock.advance(restEnd-start);
    for(const status of blockers){
      host.status=status;
      await drain();
      expect(db.query("SELECT count(*) AS count FROM jobs WHERE account_key='A'").get().count).toBe(0);
      expect(history()).toMatchObject({pendingTotal:0,waitingRechecks:[{account_key:'A',resting:false}],total:1});
      clock.advance(60000);
    }
    host.status=healthy;
    await drain();
    const jobs=db.query("SELECT state,due_at,dedupe_key FROM jobs WHERE account_key='A'").all();
    expect(jobs).toEqual([{state:'done',due_at:clock.now(),dedupe_key:`limit:A:${clock.now()}`}]);
    expect(history()).toMatchObject({pendingTotal:0,waitingRecheckTotal:0,total:2});
    expect(getRule(db,'A').next_quality).toBe(clock.now()+30*60000);
  }finally{await engine.stop();db.close();}
});

for(const [code,count] of [['probe_no_first_ticket',1],['probe_no_second_ticket',2],['new_ticket',2],
  ['incomplete_response',2],['transport_error',1],['gateway_http_503',1],['invalid_ticket_header',1]]){
  test('门票异常同轮补测并按糖果结果恢复或隔离 '+code,async()=>{
    const {db,host,clock,engine,run}=await fixture();
    let requests=0;
    try{
      saveSettings(db,3,{candy:false},clock.now());
      const adapter=new MagpieHost({fetcher:async()=>{
        const first=++requests%count!==0;
        if(code==='transport_error')throw Error('offline');
        if(code==='gateway_http_503')return new Response(null,{status:503});
        if(!first && code==='incomplete_response')return Response.json({status:'incomplete',output:[]});
        const ticket=first?'original':code==='new_ticket'?'different':code==='invalid_ticket_header'?'invalid header':null;
        return Response.json({status:'completed',output:[]},{headers:ticket?{'x-codex-turn-state':ticket}:{}});
      }});
      host.capabilities=adapter.capabilities;host.probeOnce=adapter.probeOnce.bind(adapter);
      for(const [mode,text,category,quality,enabled] of [['probe','18','fail','degraded',0],['quality','21','pass','healthy',1]]){
        clock.advance(1000);host.textReply={outcome:'completed',text};
        const job=await run(mode,'A',mode==='quality'?'batch':'manual');
        const [record]=listHistory(db).items;
        expect(record.evidence).toMatchObject([{item:'probe',code,outcome:'unknown',gatewayRequestCount:count},{item:'candy',outcome:category}]);
        expect(record.category).toBe(category);
        expect(JSON.parse(job.options_json).items).toEqual(['probe','candy']);
        expect(getAccount(db,'A')).toMatchObject({quality,observed_on:enabled});
        expect(db.query("SELECT reason FROM holds WHERE account_key='A'").all()).toEqual(enabled?[]:[{reason:'quality'}]);
      }
      expect(requests).toBe(count*2);
      expect(host.calls).toEqual([['A','candy'],['A','candy']]);
      expect(host.writes).toEqual([['A',false],['A',true]]);
    }finally{await engine.stop();db.close();}
  });
}

test('单测门票补测期间展示两个阶段并合并同账号手动糖果，不提前隔离',async()=>{
  const {db,engine,host}=await fixture();
  try{
    host.probeReply={outcome:'fail',code:'new_ticket'};
    let progress,shared,held;
    host.runPinned=async()=>{
      progress=readProgress(db,null,'original');
      held=db.query("SELECT reason FROM holds WHERE account_key='A'").all();
      shared=engine.submit({source:'manual',mode:'candy',accountKey:'A',requestId:'also'});
      return {outcome:'completed',text:'21'};
    };
    const initial=engine.submit({source:'manual',mode:'probe',accountKey:'A',requestId:'original'});
    engine.fillSlots();await Promise.all(engine.running);
    expect(progress).toMatchObject({stage:{item:'candy',items:2,completed:1}});
    expect(shared.jobIds).toEqual(initial.jobIds);
    expect(held).toEqual([]);
    expect(readProgress(db,null,'also')).toMatchObject({total:1,finished:1,skip:0});
    expect(getAccount(db,'A').quality).toBe('healthy');
    expect(db.query('SELECT mode FROM history').all()).toEqual([{mode:'probe+candy'}]);
  }finally{await engine.stop();db.close();}
});

test('门票补测中手动关闭，迟到的通过不能启用账号，历史保留实际检测项目',async()=>{
  const {db,engine,clock,drain,host}=await fixture();
  try{
    host.probeReply={outcome:'unknown',code:'probe_no_second_ticket'};
    host.runPinned=async()=>{
      userAction(db,'A',false,getAccount(db,'A').intent_rev,'stop',clock.now());
      return {outcome:'completed',text:'21'};
    };
    engine.submit({source:'manual',mode:'probe',accountKey:'A',requestId:'check'});
    await drain();
    expect(readProgress(db,null,'check')).toMatchObject({total:1,finished:1,stopped:1});
    expect(getAccount(db,'A')).toMatchObject({quality:'pending',observed_on:0,manual:'manual_off'});
    expect(host.writes).toEqual([['A',false]]);
    expect(db.query('SELECT mode,category FROM history').get()).toEqual({mode:'probe+candy',category:'skip'});
  }finally{await engine.stop();db.close();}
});

test('门票补测遵守限流、额度复核和配置，已安排的检测不重复',async()=>{
  const {db,host,engine,run,clock}=await fixture();
  try{
    host.probeReply={outcome:'unknown',code:'incomplete_response'};
    await run('quality');
    expect(host.calls).toEqual([['A','probe'],['A','candy']]);
    host.calls=[];
    const original=host.probeOnce.bind(host);
    host.probeOnce=async account=>{host.status.quota.week.state='full';return original(account);};
    await run('probe');
    expect(host.calls).toEqual([['A','probe']]);
    expect(JSON.parse(db.query('SELECT evidence_json FROM history ORDER BY rowid DESC LIMIT 1').get().evidence_json)[1])
      .toMatchObject({item:'candy',outcome:'gate_closed',code:'quota_week_full'});
    expect(getAccount(db,'A').observed_on).toBe(0);
    host.status.quota.week.state='ok';host.probeOnce=original;
    host.calls=[];
    for(const code of ['probe_http_429','gateway_http_429','interrupted']){
      host.probeReply={outcome:'unknown',code};
      await run('quality');
    }
    expect(host.calls).toEqual(Array(3).fill(['A','probe']));
    saveSettings(db,3,{model:'gpt-6-luna',fingerprint:true,candy:false},clock.now());
    host.rows[0].models[0].id='gpt-6-luna';
    host.calls=[];host.probeReply={outcome:'unknown',code:'request_timeout'};
    await run('probe');
    expect(host.calls.map(call=>call[1])).toEqual(['probe','fingerprint','fingerprint','fingerprint','candy']);
    expect(getAccount(db,'A')).toMatchObject({quality:'healthy',observed_on:1});
  }finally{await engine.stop();db.close();}
});

test('已确认的探针额度 429 只记录限流并停止后续糖果检测',async()=>{
  const {db,host,engine,drain}=await fixture();
  try{
    let requests=0;
    const adapter=new MagpieHost({fetcher:async()=>{requests++;return Response.json({error:{type:'usage_limit_reached'}},{status:429});}});
    host.capabilities=adapter.capabilities;host.probeOnce=adapter.probeOnce.bind(adapter);
    engine.submit({source:'batch',mode:'quality',accountKeys:['A'],requestId:'limited'});await drain();
    const [record]=listHistory(db).items;
    expect(record.category).toBe('limit');expect(record.evidence.map(row=>row.outcome)).toEqual(['limit','not_sent']);
    expect(requests).toBe(1);expect(host.calls).toHaveLength(0);
    expect(db.query("SELECT reason FROM holds WHERE account_key='A'").all()).toEqual([{reason:'limit'}]);
  }finally{await engine.stop();db.close();}
});

test('组合检测整轮完成前可读到糖果阶段、起始时间和已完成子项',async()=>{
  const {db,host,clock,engine}=await fixture();const gate=Promise.withResolvers(),entered=Promise.withResolvers();
  host.runPinned=async()=>{entered.resolve();await gate.promise;return {outcome:'completed',text:'21'};};
  try{
    engine.submit({source:'batch',mode:'quality',accountKeys:['A'],requestId:'progress'});
    await engine.tick();await entered.promise;
    expect(readProgress(db,null,'progress')).toMatchObject({running:1,finished:0,stage:{item:'candy',items:2,completed:1,reserved_at:clock.now()}});
  }finally{gate.resolve();await Promise.all(engine.running);await engine.stop();db.close();}
});

test('迟到的低用量读数不能覆盖较新的满额读数',async()=>{
  const {db,engine}=await fixture();
  try{
    const quota=(readAt,used)=>({week:{state:used>=100?'full':'ok',used},five:{state:'unlimited'},report:{readAt}});
    engine.updateAccountStatus('A',{quota:quota(200,100)});
    engine.updateAccountStatus('A',{quota:quota(100,12),login:'required'});
    expect(engine.statusByKey.get('A')).toMatchObject({login:'required',quota:{week:{state:'full',used:100},report:{readAt:200}}});
    engine.updateAccountStatus('A',{quota:quota(300,8)});expect(engine.statusByKey.get('A').quota.week.used).toBe(8);
  }finally{await engine.stop();db.close();}
});

test('HTML 请求超时与截图失败分别记入历史',async()=>{
  const {db,host,engine,run}=await fixture();
  try {
    let renderCalls=0;
    engine.render=async()=>{renderCalls++;throw Error('render_failed');};
    const code=job=>JSON.parse(db.query('SELECT evidence_json FROM history WHERE run_id=?').get(job.job_id).evidence_json)[0].code;
    host.runPinned=async(account,settings,input,instructions,signal,options)=>{
      expect(options).toEqual({mode:'html',guard:expect.any(Function)});
      expect(options.guard()).toBe(true);
      throw new DOMException('Timed out','TimeoutError');
    };
    expect(code(await run('html'))).toBe('request_timeout');expect(renderCalls).toBe(0);
    host.runPinned=async()=>({outcome:'completed',text:'<html></html>'});
    expect(code(await run('html'))).toBe('html_failed');expect(renderCalls).toBe(1);
  } finally {await engine.stop();db.close();}
});

test('组合要求下 A 单项通过恢复；未选择的 B 可以单独检测', async()=>{
  const {db,host,run}=await fixture();
  try {
    host.textReply={outcome:'completed',text:'18'};
    await run();
    expect(getAccount(db,'A')).toMatchObject({quality:'degraded',owner:'plugin',observed_on:0});
    host.textReply={outcome:'completed',text:'21'};
    await run();
    expect(getAccount(db,'A')).toMatchObject({quality:'healthy',observed_on:1});
    await run('quality');await run('probe','B');
    expect(host.writes).toEqual([['A',false],['A',true]]);
    expect(host.calls).toEqual([['A','candy'],['A','candy'],['A','probe'],['A','candy'],['B','probe']]);
    expect(listHistory(db).total).toBe(4);
    expect(db.query("SELECT count(*) AS n FROM rules WHERE account_key='B'").get().n).toBe(0);
  } finally {db.close();}
});

test('新安装未配置透传时先跳过，首发缺票且补测无结论时保持待判定隔离',async()=>{
  const {db,host,clock,run}=await fixture();
  try {
    host.probeReply={outcome:'unknown',code:'probe_no_first_ticket',gatewayRequestCount:1};
    host.textReply={outcome:'unknown',code:'no_final'};
    for(const [configured,expected] of [[false,'probe_setup_required'],[true,'probe_missing_after_passthrough'],[null,'probe_no_first_ticket']]){
      host.status.ticketHeaderConfigured=configured;
      clock.advance(1000);
      await run('probe');
      const record=listHistory(db).items[0];
      if(configured!==false){
        expect(record.evidence[1]).toMatchObject({item:'candy',outcome:'unknown',code:'no_final'});
        expect(getAccount(db,'A').quality).toBe('pending');
      }
      expect(record.category).toBe(configured===false?'skip':'unknown');
      expect(record.evidence[0]).toMatchObject({code:expected,gatewayRequestCount:configured===false?0:1});
      expect(getAccount(db,'A').observed_on).toBe(configured===false?1:0);
      if(configured===false){expect(host.calls).toEqual([]);expect(host.writes).toEqual([]);}
    }
  }finally{db.close();}
});

test('超过两次上限时探针零发送，糖果结果仍影响组合',async()=>{
  const {db,host,run}=await fixture();
  try {
    host.capabilities.probe={maxWire:3,coversHostRetries:true,accountBoundVerdict:true};
    await run('quality','A','batch');
    expect(host.calls).toEqual([['A','candy']]);
    expect(host.writes).toEqual([]);
    expect(listHistory(db).items[0].evidence.map(sample=>sample.outcome)).toEqual(['unknown','pass']);
    expect(listHistory(db).items[0].category).toBe('pass');
    host.textReply={outcome:'completed',text:'18'};
    await run('quality','A','batch');
    expect(host.calls).toEqual([['A','candy'],['A','candy']]);
    expect(host.writes).toEqual([['A',false]]);
  } finally {db.close();}
});

test('手动禁用不会因额度恢复就开启，但有效满血复测会开启',async()=>{
  const {db,host,clock,run,drain}=await fixture();
  try {
    userAction(db,'A',false,0,'manual-off',clock.now()); await drain();
    host.status.quota.week={state:'full',resetAt:clock.now()+10000};
    await run();
    expect(host.calls).toHaveLength(0);
    expect(host.writes).toEqual([['A',false]]);
    host.status.quota.week={state:'ok'}; await run('quality');
    expect(host.writes).toEqual([['A',false],['A',true]]);
    expect(getAccount(db,'A').manual).toBe('auto');
  } finally {db.close();}
});

test('重新同步账号时保留手动禁用状态',async()=>{
  const {db,host,engine,clock,drain}=await fixture();
  try{
    userAction(db,'A',false,getAccount(db,'A').intent_rev,'relogin-off',clock.now());await drain();
    host.rows[0].observedOn=true;
    await engine.reload();
    expect(getAccount(db,'A').manual).toBe('manual_off');
    await drain();
    expect(host.rows[0].observedOn).toBe(false);
    expect(getAccount(db,'A')).toMatchObject({observed_on:0,manual:'manual_off'});
  }finally{await engine.stop();db.close();}
});

test('手动启用后检测降智会保持质量隔离和关闭调度',async()=>{
  const {db,host,engine,clock,drain}=await fixture();
  try{
    userAction(db,'A',false,getAccount(db,'A').intent_rev,'quality-off',clock.now());await drain();
    userAction(db,'A',true,getAccount(db,'A').intent_rev,'quality-on',clock.now());await drain();
    host.textReply={outcome:'completed',text:'18'};
    engine.submit({source:'manual',mode:'candy',accountKey:'A',requestId:'quality-fail'});await drain();
    expect(getAccount(db,'A')).toMatchObject({observed_on:0,quality:'degraded'});
    expect(db.query("SELECT 1 FROM holds WHERE account_key='A' AND reason='quality'").get()).toBeTruthy();
    host.rows[0].observedOn=true;
    await engine.reload();
    expect(getAccount(db,'A')).toMatchObject({observed_on:1,manual:'auto',quality:'degraded'});
    await drain();
    expect(host.rows[0].observedOn).toBe(false);
    expect(getAccount(db,'A').observed_on).toBe(0);
  }finally{await engine.stop();db.close();}
});

test('五分钟计划等待选择账号，到期探针未知禁用，下个周期通过后恢复',async()=>{
  const {db,engine,clock,host,drain}=await fixture();
  try {
    selectAccounts(db,3,[],host.rows,clock.now());
    saveSettings(db,4,{qualityMinutes:5,candy:false,htmlAuto:false},clock.now());
    clock.advance(5*60000);await drain();
    expect(listHistory(db).total).toBe(0);
    selectAccounts(db,5,['A'],host.rows,clock.now());
    host.capabilities.probe=false;
    clock.advance(5*60000-1);await drain();
    expect(listHistory(db).total).toBe(0);
    clock.advance(1);await drain();
    expect(listHistory(db).items[0]).toMatchObject({account_key:'A',category:'unknown',source:'scheduled',after_quality:'pending'});
    expect(host.writes).toEqual([['A',false]]);
    host.capabilities.probe={maxWire:1,coversHostRetries:true,accountBoundVerdict:true};
    clock.advance(5*60000);await drain();
    expect(listHistory(db).total).toBe(2);
    expect(listHistory(db).items[0].category).toBe('pass');
    expect(host.calls).toEqual([['A','probe']]);
    expect(host.writes).toEqual([['A',false],['A',true]]);
    expect(getAccount(db,'B').observed_on).toBe(1);
  } finally {await engine.stop();db.close();}
});

test('发送后重启，同轮不能重发',async()=>{
  const {db,host,clock,engine}=await fixture();
  try {
    engine.submit({source:'manual',mode:'probe',accountKey:'A',requestId:'reserve'});
    const job=claim(db,engine.epoch,clock.now());
    expect(reserveAttempt(db,job,'probe',clock.now())).toBe(true);
    expect(reserveAttempt(db,job,'probe',clock.now())).toBe(false);
    const second=new Engine(db,host,{now:clock.now});
    expect(reserveAttempt(db,job,'probe',clock.now())).toBe(false);
    expect(claim(db,second.epoch,clock.now())).toBeNull();
    expect(db.query('SELECT state FROM jobs').get().state).toBe('interrupted');
  } finally {db.close();}
});

test('关停期间不检测，重启丢弃旧自动任务并按重启时间重新计时',async()=>{
  const {db,host,clock,engine}=await fixture();
  saveSettings(db,3,{qualityMinutes:5,htmlAuto:false,candy:false},clock.now());
  clock.advance(5*60000);
  engine.schedule(clock.now());
  const queued=db.query("SELECT job_id FROM jobs WHERE state='queued'").get().job_id;
  await engine.stop();
  clock.advance(3*3600000);
  await engine.tick();
  expect(host.calls).toEqual([]);
  const restarted=new Engine(db,host,{now:clock.now});
  try{
    expect(db.query('SELECT state FROM jobs WHERE job_id=?').get(queued).state).toBe('cancelled');
    expect(getRule(db,'A').next_quality).toBe(clock.now()+5*60000);
    const drain=async()=>{await restarted.tick();await Promise.all(restarted.running);};
    await drain();
    clock.advance(5*60000-1);await drain();
    expect(host.calls).toEqual([]);
    clock.advance(1);await drain();
    expect(host.calls).toEqual([['A','probe']]);
    expect(listHistory(db).total).toBe(1);
  }finally{await restarted.stop();db.close();}
});

test('定时检测不反复排队或记录静置，手动组检仍执行且保留登录保护',async()=>{
  const {db,host,clock,engine,drain}=await fixture();
  try{
    saveSettings(db,3,{qualityMinutes:5,htmlAuto:false,candy:false,restEnabled:true},clock.now());
    const initial=clock.now(),restEnd=initial+30*60000;
    db.query("UPDATE accounts SET rest_until=? WHERE account_key='A'").run(restEnd);
    clock.advance(5*60000);engine.schedule(clock.now());
    expect(getRule(db,'A').next_quality).toBe(restEnd);
    expect(db.query('SELECT count(*) AS count FROM jobs').get().count).toBe(0);
    host.status.login='required';
    engine.submit({source:'batch',mode:'quality',accountKeys:['A'],requestId:'group-login'});
    await drain();
    expect(host.calls).toEqual([]);
    expect(listHistory(db,{source:'batch'}).items[0].evidence[0].code).toBe('login_required');
    host.status.login='ok';
    clock.advance(1000);
    const stale=enqueue(db,{key:'A',source:'scheduled',mode:'quality',dedupe:'scheduled:old'},clock.now());
    engine.submit({source:'batch',mode:'quality',accountKeys:['A'],requestId:'group-now'});
    await drain();
    expect(db.query('SELECT state FROM jobs WHERE job_id=?').get(stale).state).toBe('done');
    expect(host.calls).toEqual([['A','probe']]);
    expect(listHistory(db,{source:'batch'}).items[0].category).toBe('pass');
    expect(getRule(db,'A').next_quality).toBe(clock.now()+5*60000);
  }finally{await engine.stop();db.close();}
});

test('多选历史整批撤回、三秒截止、历史与图库独立清理',async()=>{
  const {db,clock,run}=await fixture();
  try {
    const one=await run(),two=await run();
    const ids=[one.job_id,two.job_id];
    const batch=hideBatch(db,'history',ids,null,clock.now());
    expect(listHistory(db).total).toBe(0);
    expect(undoBatch(db,batch.batchId,clock.now()+2999).restored).toBe(2);
    const again=hideBatch(db,'history',ids,null,clock.now());
    expect(()=>undoBatch(db,again.batchId,clock.now()+3000)).toThrow('undo_expired');
    db.query("INSERT INTO pictures(picture_id,account_key,run_id,captured_at,source,model,effort,width,height,webp) VALUES('p','A',?,?,'manual','demo','high',1,1,X'ff')").run(one.job_id,clock.now());
    clearKind(db,'history');
    expect(listPictures(db,'A')[0].run_id).toBeNull();
    const standalone=listHistory(db,{key:'A',includeHtml:true,types:[]});
    expect(standalone.total).toBe(1);
    expect(standalone.items[0].standalone_picture).toBe('p');
    clearKind(db,'image');expect(listPictures(db,'A')).toHaveLength(0);
  } finally {db.close();}
});
