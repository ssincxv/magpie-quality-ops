import {test,expect} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {appState,getSettings,saveSettings,selectAccounts} from '../src/db/catalog.mjs';
import {changeGroup,listGroups} from '../src/db/groups.mjs';
import {readCap,setCap} from '../src/db/stability.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {claim,enqueue,finishQualityBatches,pendingQualityJob,pendingScopeJob} from '../src/runtime/queue.mjs';
import {queueAction,userAction} from '../src/runtime/actions.mjs';
import {admitConversation} from '../src/http/admission.mjs';
import {FakeClock,FakeHost} from './support/fakes.mjs';
import {readQuotaCard} from '../src/host/eligibility.mjs';
import {MagpieHost} from '../src/host/magpie.mjs';

const minute=60000;
async function fixture(run,patch={}){
  const db=openStore(':memory:'),host=new FakeHost(),clock=new FakeClock();
  const start=()=>new Engine(db,host,{now:clock.now,render:async()=>null});
  let engine=start();
  const save=values=>saveSettings(db,appState(db).config_rev,values,clock.now());
  const tick=async(count=4)=>{
    for(let step=0;step<count;step++){
      await engine.tick();
      while(engine.running.size)await Promise.all(engine.running);
    }
  };
  const active=()=>host.rows.filter(row=>row.observedOn).map(row=>row.accountKey);
  const submit=async(accountKey,mode='quality')=>{
    engine.submit({source:accountKey?'manual':'batch',mode,accountKey,requestId:crypto.randomUUID()});
    await tick();
  };
  const restart=async()=>{await engine.stop();engine=start();await engine.reload();await tick();};
  const overview=()=>engine.single.overview(getSettings(db),clock.now());
  try{
    const rows=await engine.reload();
    save({singleAccount:true,model:'gpt-test',effort:'medium',probe:true,candy:false,htmlAuto:false,qualityMinutes:30,
      restMinutes:60,minimumRestMinutes:15,observationMinutes:5,observationFailureBuckets:1,...patch});
    selectAccounts(db,appState(db).config_rev,['A','B'],rows,clock.now());
    await run({db,clock,host,tick,active,submit,save,restart,overview,engine});
  }finally{await engine.stop();db.close();}
}

test('分组队列只含启用组，当前账号优先且等待位次连续',()=>fixture(async({db,engine,clock})=>{
  db.exec("INSERT INTO monitor_groups(id,name) VALUES('g','Group')");
  const keys=['A','B'];
  const settings={...getSettings(db),singleOrder:'manual',singleQueue:['B','A']};
  for(let membership=0;membership<4;membership++){
    db.exec('DELETE FROM group_members');
    const scope=key=>membership & (1<<keys.indexOf(key))?'g':'';
    for(const key of keys)if(scope(key))db.query("INSERT INTO group_members VALUES(?,'g')").run(key);
    for(let enabled=0;enabled<4;enabled++){
      settings.ungroupedEnabled=!!(enabled & 1);
      db.query('UPDATE monitor_groups SET enabled=?').run(enabled>>1);
      for(const first of [null,...keys])for(const second of [null,...keys]){
        engine.single.choose('',first);engine.single.choose('g',second);
        const result=engine.single.overview(settings,clock.now());
        const active=[],waiting=[];
        for(const [group,current,flag] of [['',first,1],['g',second,2]]){
          const members=['B','A'].filter(key=>scope(key)===group && (enabled & flag));
          const rest=members.filter(key=>key!==current);
          const head=members.includes(current)?[current]:[];
          expect(result.queues[group]??[]).toEqual(head.concat(rest));
          for(const key of members)expect(result.accounts.get(key).position).toBe(key===current?null:rest.indexOf(key)+1);
          active.push(...head);waiting.push(...rest);
        }
        expect(result.queue).toEqual(active.concat(waiting));
        expect(result.currentKey).toBe(active[0]??null);
      }
    }
  }
}));

test('在用账号的临时失败只推迟复测，恢复时间由重试配置决定',async()=>{
  for(const delay of [1,2,5,60])for(const code of ['transport_error','request_timeout','model_unavailable']){
    await fixture(async({tick,host,clock,active})=>{
      await tick();host.calls=[];host.writes=[];
      host.textReply={outcome:'unknown',code:'no_final'};
      host.probeReply={outcome:'unknown',code};clock.advance(30*minute);await tick();
      const first=code==='model_unavailable'?[['A','probe']]:[['A','probe'],['A','candy']];
      host.probeReply={outcome:'pass'};clock.advance(delay*minute-1);await tick();
      expect(host.calls).toEqual(first);expect(active()).toEqual(['A']);
      clock.advance(1);await tick();
      expect(host.calls).toEqual([...first,['A','probe']]);expect(host.writes).toEqual([]);
    },{unknownRetryMinutes:delay});
  }
});

test('批次成员差集只影响同组共享的排队任务，手动任务独立存活',()=>fixture(async({db,engine,clock})=>{
  const change=command=>changeGroup(db,{expectedRev:appState(db).config_rev,...command},getSettings(db),clock.now());
  change({action:'create',name:'Other'});change({action:'assign',id:listGroups(db)[0].id,accountKeys:['B']});
  const batches=mask=>['one','two','three'].filter((_,index)=>mask & (1<<index));
  const add=(key,source,mask,dedupe)=>{
    const job=enqueue(db,{key,source,mode:'quality',dedupe},clock.now());
    db.query("UPDATE jobs SET options_json=json_set(options_json,'$.batchIds',json(?)) WHERE job_id=?").run(JSON.stringify(batches(mask)),job);
    return job;
  };
  for(let winner=1;winner<8;winner++)for(let other=1;other<8;other++)for(const source of ['batch','manual']){
    db.exec('DELETE FROM jobs');
    const first=add('A','manual',winner,'first');
    db.query("UPDATE jobs SET state='done',worker_epoch=? WHERE job_id=?").run(engine.epoch,first);
    const second=add('A',source,other,'same'),separate=add('B',source,other,'separate');
    const read=job=>db.query("SELECT state,json_extract(options_json,'$.batchIds') AS batches FROM jobs WHERE job_id=?").get(job);
    const untouched=read(separate);
    expect(finishQualityBatches(db,first,'',clock.now())).toBe(true);
    const remainder=other & ~winner;
    const result=read(second);
    expect(result.state).toBe(!remainder && source==='batch'?'cancelled':'queued');
    if(result.state==='queued')expect(JSON.parse(result.batches)).toEqual(batches(remainder));
    expect(read(separate)).toEqual(untouched);
    finishQualityBatches(db,first,'',clock.now());expect(read(second)).toEqual(result);
  }
}));

test('并发快照枚举直连、宿主已计入、尚未计入、释放和过期组合',()=>fixture(async({host,engine})=>{
  host.accountConcurrency=async()=>new Map();
  const single=engine.single;
  for(let existing=0;existing<=4;existing++)for(let added=0;added<=4;added++){
    single.leases.clear();
    const prior=Array.from({length:existing},()=>({key:'A',responding:true}));
    for(const lease of prior)single.leases.add(lease);
    single.reading=null;
    const snapshot=single.limits();await snapshot.values;
    single.leases.add({key:'B'});
    for(let index=0;index<added;index++)single.leases.add({key:'A'});
    for(let released=0;released<=existing;released++){
      for(let used=0;used<=5;used++)for(let limit=0;limit<=6;limit++){
        const allowed=limit===0 || (used+added<limit && existing-released+added<limit);
        expect(single.hasCapacity('A',{used,limit},snapshot)).toBe(allowed);
        expect(single.hasCapacity('A',{used,limit},{})).toBe(false);
      }
      if(released<existing)single.leases.delete(prior[released]);
    }
  }
  single.leases.clear();
}));

test('空闲调度器中待检测与可领取资格同窗，跨午夜、导入和手动例外',()=>fixture(async({db,engine,clock})=>{
  const settings=getSettings(db);
  for(const source of ['scheduled','manual','event','batch'])for(const override of [0,1])for(const pending of [0,1])for(const on of [0,1]){
    const manual=['manual','batch'].includes(source);
    for(const minutes of [-61,-60,-1,0,1,59,60])for(const delay of [-1,0,1]){
      const time=clock.now()+minutes*minute;
      db.exec('DELETE FROM jobs');
      db.query("UPDATE accounts SET schedule_override=?,import_pending=?,observed_on=?,import_ready_at=? WHERE account_key='A'").run(override,pending,on,clock.now());
      const id=enqueue(db,{key:'A',source,mode:'quality',dedupe:'window'},time+delay);
      const eligible=!!((override || minutes>=-60 && minutes<60) && (!pending || !on) && (manual || minutes>=0) && delay<=0);
      expect(!!pendingQualityJob(db,settings,time)).toBe(eligible);
      expect(!!pendingScopeJob(db,'',settings,time)).toBe(eligible);
      expect(claim(db,engine.epoch,time)?.job_id).toBe(eligible?id:undefined);
    }
  }
},{timeZone:'UTC',accountHoursEnabled:true,accountHoursStart:'23:00',accountHoursEnd:'01:00'}));

for(const category of ['unknown','skip'])test('P1 保留满血在用账号并按未知间隔复测 '+category,()=>fixture(async({tick,host,engine,active,clock,db})=>{
  await tick();host.writes=[];host.calls=[];
  if(category==='unknown')host.textReply={outcome:'unknown'};
  else host.status.quota.week.state='unknown';
  clock.advance(30*minute);await tick();
  expect(active()).toEqual(['A']);expect(host.writes).toEqual([]);
  expect(db.query("SELECT phase FROM quality_cycles WHERE account_key='A'").get().phase).toBe('retry');
  host.status.quota.week.state='ok';host.textReply={outcome:'completed',text:'21'};
  const lease=await engine.single.acquire('gpt-test',AbortSignal.timeout(1200));
  expect(lease.target.accountKey).toBe('A');lease.release();host.calls=[];
  clock.advance(5*minute-1);await tick();expect(host.calls).toEqual([]);
  clock.advance(1);await tick();expect(host.calls).toEqual([['A','candy']]);
},{probe:false,candy:true,unknownRetryMinutes:5}));

for(const code of ['transport_error','request_timeout','model_unavailable','probe_no_first_ticket','probe_no_second_ticket','new_ticket']){
  test('在用账号补测通过后按满血间隔巡检，模型不可用则按未知间隔复测 '+code,()=>fixture(async({tick,host,clock,db,active})=>{
    await tick();host.calls=[];host.writes=[];
    host.probeReply={outcome:'unknown',code};clock.advance(30*minute);await tick();
    expect(db.query("SELECT reason FROM holds WHERE account_key='A'").all()).toEqual([]);
    expect(host.writes).toEqual([]);expect(active()).toEqual(['A']);
    const unavailable=code==='model_unavailable';
    const first=unavailable?[['A','probe']]:[['A','probe'],['A','candy']];
    host.probeReply={outcome:'pass'};clock.advance((unavailable?5:30)*minute-1);await tick();
    expect(host.calls).toEqual(first);
    clock.advance(1);await tick();expect(host.calls).toEqual([...first,['A','probe']]);
  }));
}

test('P1 只修改组内检测配置不切换业务账号',()=>fixture(async({db,host,tick,submit,active,clock,overview})=>{
  const change=command=>changeGroup(db,{expectedRev:appState(db).config_rev,...command},getSettings(db),clock.now());
  change({action:'create',name:'Test'});const group=listGroups(db)[0];
  change({action:'assign',id:group.id,accountKeys:['A','B']});await tick(6);await submit('B','probe');
  userAction(db,'B',true,db.query("SELECT intent_rev FROM accounts WHERE account_key='B'").get().intent_rev,crypto.randomUUID(),clock.now());
  await tick(6);expect(active()).toEqual(['B']);host.writes=[];host.calls=[];
  for(const probe of [true,false,true]){
    change({...group,action:'update',effort:'high',probe});await tick(6);
    expect(overview().currentKey).toBe('B');expect(active()).toEqual(['B']);expect(host.writes).toEqual([]);
  }
  for(const effort of ['medium','high'])for(let mask=0;mask<8;mask++){
    change({...group,action:'update',effort,probe:!!(mask&1),candy:!!(mask&2),fingerprint:!!(mask&4)});
    await tick(2);
    expect(overview().currentKey).toBe('B');expect(active()).toEqual(['B']);expect(host.writes).toEqual([]);
  }
  expect(host.calls).toEqual([]);
}));

test('P1 未配置正式检测仍保留业务和额度保护',()=>fixture(async({tick,save,host,active,clock,submit,engine})=>{
  await tick();await submit('B','probe');host.calls=[];
  save({probe:false,monitorEnabled:true});clock.advance(31*minute);await tick();await engine.monitor.drain();
  expect(active()).toEqual(['A']);
  host.eligibility=async account=>account.accountKey==='A'?{...host.status,quota:{...host.status.quota,five:{state:'full'}}}:host.status;
  clock.advance(minute);await tick(8);await engine.monitor.drain();expect(active()).toEqual(['B']);
  expect(host.calls.some(call=>call[1]==='probe')).toBe(false);
}));

for(const stage of ['queued','running'])test('P1 批量复用单测后首个通过即停 '+stage,()=>fixture(async({tick,host,engine,active,db})=>{
  await tick();const started=Promise.withResolvers(),finish=Promise.withResolvers();host.calls=[];
  host.probeOnce=async account=>{host.calls.push(account.accountKey);started.resolve();return finish.promise;};
  const single=engine.submit({source:'manual',mode:'probe',accountKey:'A',requestId:crypto.randomUUID()});
  try{
    if(stage==='running'){engine.fillSlots();await started.promise;}
    const batch=engine.submit({source:'batch',mode:'quality',accountKeys:['A','B'],requestId:crypto.randomUUID()});
    expect(batch.jobIds[0]).toBe(single.jobIds[0]);finish.resolve({outcome:'pass'});await tick(6);
    expect(host.calls).toEqual(['A']);expect(active()).toEqual(['A']);
    expect(db.query('SELECT state FROM jobs WHERE job_id=?').get(batch.jobIds[1]).state).toBe('cancelled');
  }finally{finish.resolve({outcome:'pass'});}
}));

test('P1 复用多个独立单测时首个通过后解除同批次的切换权限',()=>fixture(async({tick,host,engine,active})=>{
  await tick();host.calls=[];host.writes=[];
  const ids=['A','B'].map(accountKey=>engine.submit({source:'manual',accountKey,mode:'probe',requestId:crypto.randomUUID()}).jobIds[0]);
  const batch=engine.submit({source:'batch',mode:'quality',requestId:crypto.randomUUID()});
  expect(batch.jobIds).toEqual(ids);await tick(6);
  expect(host.calls).toEqual([['A','probe'],['B','probe']]);
  expect(active()).toEqual(['A']);expect(host.writes).toEqual([]);
}));

test('P1 两个批次共享候补时保留尚未通过的批次',()=>fixture(async({tick,host,engine,active})=>{
  await tick();host.calls=[];
  const batch=accountKeys=>engine.submit({source:'batch',mode:'quality',accountKeys,requestId:crypto.randomUUID()});
  const first=batch(['A','B']),second=batch(['B']);
  expect(second.jobIds).toEqual(first.jobIds.slice(1));await tick(6);
  expect(host.calls).toEqual([['A','probe'],['B','probe']]);expect(active()).toEqual(['B']);
}));

test('P1 宿主已有直连请求时只放行剩余并发',()=>fixture(async({tick,host,engine})=>{
  await tick();host.accountConcurrency=async()=>new Map([['A',{used:1,limit:2}]]);
  const stop=new AbortController();const granted=[];
  const requests=Array.from({length:4},()=>engine.single.acquire('gpt-test',stop.signal).then(lease=>granted.push(lease)));
  const done=Promise.allSettled(requests);
  try{
    await Bun.sleep(180);expect(granted.length).toBe(1);expect(engine.single.waiting).toBe(3);
    engine.single.reading=null;
    await Bun.sleep(180);expect(granted.length).toBe(1);
    granted[0].release();await Bun.sleep(180);expect(granted.length).toBe(2);
  }finally{stop.abort();await done;for(const lease of granted)lease.release();}
}));

test('P1 宿主已计入的在途流不重复占用并发',()=>fixture(async({tick,host,engine})=>{
  await tick();let used=0;
  host.accountConcurrency=async()=>new Map([['A',{used,limit:2}]]);
  const first=await engine.single.acquire('gpt-test',AbortSignal.timeout(1000));
  try{
    first.touch();used=1;engine.single.reading=null;
    const second=await engine.single.acquire('gpt-test',AbortSignal.timeout(1000));
    expect(engine.single.leases.size).toBe(2);second.release();
  }finally{first.release();}
}));

test('P1 跨过启用时段的排队任务不能无限续期',()=>fixture(async({tick,host,engine,clock,active,db})=>{
  await tick();const started=Promise.withResolvers(),finish=Promise.withResolvers();
  host.probeOnce=async()=>{started.resolve();return finish.promise;};
  engine.submit({source:'batch',mode:'quality',requestId:crypto.randomUUID()});engine.fillSlots();
  try{await started.promise;clock.advance(minute);await engine.tick();}finally{finish.resolve({outcome:'pass'});}
  await Promise.all(engine.running);await tick();expect(active()).toEqual([]);
  expect(db.query("SELECT count(*) AS count FROM jobs WHERE state='queued'").get().count).toBe(1);
  await expect(engine.single.acquire('gpt-test',AbortSignal.timeout(800))).rejects.toThrow('single_no_accounts');
  expect(engine.single.waiting).toBe(0);
  clock.advance((24*60-1)*minute);await tick(6);
  expect(active()).toEqual(['B']);
  expect(db.query("SELECT count(*) AS count FROM jobs WHERE state='queued'").get().count).toBe(0);
},{timeZone:'UTC',accountHoursEnabled:true,accountHoursStart:'00:00',accountHoursEnd:'00:01'}));

for(const scenario of ['already closed','closing during check','disabled during check','disabled after lease','open','manual override']){
  test('admission rechecks eligibility: '+scenario,()=>fixture(async({host,engine,db,clock,tick,save})=>{
    await tick();
    if(scenario==='already closed' || scenario==='manual override')clock.advance(minute);
    if(scenario==='manual override'){
      await tick();
      expect(host.rows.find(row=>row.accountKey==='A').observedOn).toBe(false);
      const revision=db.query("SELECT intent_rev FROM accounts WHERE account_key='A'").get().intent_rev;
      userAction(db,'A',true,revision,crypto.randomUUID(),clock.now());await tick();
    }
    if(scenario==='disabled after lease'){
      const acquire=engine.single.acquire.bind(engine.single);
      engine.single.acquire=async(...args)=>{
        const lease=await acquire(...args);
        save({ungroupedEnabled:false});
        return lease;
      };
    }
    const token=crypto.randomUUID();
    let forwarded=0;
    host.forwardConversation=async()=>{forwarded++;return new Response('ok');};
    const check=host.eligibility.bind(host);
    host.eligibility=async(...args)=>{
      const status=await check(...args);
      if(scenario==='closing during check')clock.advance(2*minute);
      if(scenario==='disabled during check')save({ungroupedEnabled:false});
      return status;
    };
    const controller=new AbortController();
    const request=new Request('http://localhost/v1/responses',{method:'POST',signal:controller.signal,
      headers:{authorization:'Bearer '+token,'x-magpie-session':'test'},body:JSON.stringify({model:'gpt-test'})});
    const timer=setTimeout(()=>controller.abort(),350);
    try{
      const response=await admitConversation({host,db,engine,credentials:{key:async()=>token}},request);
      await response.text();
      const allowed=scenario==='open' || scenario==='manual override';
      expect([response.status,forwarded]).toEqual(allowed?[200,1]:[503,0]);
      expect(engine.single.leases.size).toBe(0);
    }finally{clearTimeout(timer);}
  },{accountHoursEnabled:true,accountHoursStart:'00:00',accountHoursEnd:'00:01',timeZone:'UTC'}));
}

for(const scenario of ['refused','quota','deleted','lost','cancelled','restart','lostBeforeWrite'])test('paused switch '+scenario,()=>fixture(async({db,clock,host,engine,tick,save,submit,active,restart})=>{
  await tick();save({enabled:false});engine.configurationChanged();await submit('B');
  const group=command=>changeGroup(db,{expectedRev:appState(db).config_rev,...command},getSettings(db),clock.now());
  if(scenario==='deleted'){
    group({action:'create',name:'Switch'});
    group({action:'assign',accountKeys:['A','B'],id:listGroups(db)[0].id});
  }
  host.writes.length=0;
  const write=host.setRouting.bind(host);
  host.setRouting=async(key,on)=>{
    if(key==='B' && on){
      if(scenario==='quota')host.status.quota.five.state='full';
      if(['refused','quota','restart'].includes(scenario))throw Error('management_http_403');
      if(scenario==='lost'){await write(key,on);throw Error('reply_lost');}
      if(scenario==='lostBeforeWrite')throw Error('reply_lost');
    }
    return write(key,on);
  };
  userAction(db,'B',true,0,'switch',clock.now());
  if(scenario==='deleted')group({action:'delete',id:listGroups(db)[0].id});
  if(scenario==='cancelled')userAction(db,'B',false,1,'cancel',clock.now());
  if(scenario==='restart')await restart();
  await tick();
  if(scenario.startsWith('lost')){expect(host.writes).not.toContainEqual(['A',true]);await engine.reload();await tick();}
  if(scenario==='lost'){
    expect(active()).toEqual(['B']);expect(engine.single.current('')).toBe('B');
    expect(db.query('SELECT observed_on,host_reserve FROM accounts WHERE account_key=?').get('B')).toEqual({observed_on:1,host_reserve:0});return;
  }
  if(scenario==='quota'){expect(host.writes).toEqual([['A',false]]);return;}
  expect(host.writes).toEqual(['deleted','cancelled'].includes(scenario)?[]:[['A',false],['A',true]]);
  expect(active()).toEqual(['A']);
  if(!['deleted','cancelled'].includes(scenario))expect(engine.single.current('')).toBe('A');
}));

test('reentering single mode retains the busy healthy account',()=>fixture(async({tick,host,save,submit,active,engine})=>{
  await tick();await submit('B');
  save({singleAccount:false});engine.configurationChanged();await tick(8);
  expect(active()).toEqual(['A','B']);
  host.recentConversationAccounts=async()=>new Map([['session',{key:'B',inflight:1}]]);
  host.writes.length=0;
  save({singleAccount:true});engine.configurationChanged();await tick(8);
  expect(host.writes).toEqual([['A',false]]);
  expect(active()).toEqual(['B']);
}));

test('满血候补按可用额度连续编号，恢复后回到手动顺序',()=>fixture(async({engine,db,host,clock,save,overview})=>{
  const {readQuotaCard}=await import('../src/host/eligibility.mjs');
  db.exec("UPDATE accounts SET quality='healthy',observed_on=0; INSERT OR REPLACE INTO quality_cycles(account_key,failures,phase,finished_at) SELECT account_key,0,'healthy',1 FROM accounts");
  save({singleOrder:'manual',singleQueue:['B','A']});
  for(const age of [0,60001])for(let mask=15;mask>=0;mask--){
    const expected=[];
    for(const [index,key] of ['B','A'].entries()){
      const bits=(mask>>(2*index))&3;
      const windows=['5 hours','7 days'].map((name,period)=>({name,used:bits&(1<<period)?100:32}));
      const quota=readQuotaCard({windows,readAt:new Date(clock.now()-age).toISOString()},host.rows[index],clock.now());
      engine.statusByKey.set(key,{quota});
      if(!bits)expected.push(key);
    }
    const view=overview();
    expect(view.queue).toEqual(expected);
    expect(view.queues['']).toEqual(expected);
    for(const key of ['B','A'])expect(view.accounts.get(key)?.position??null).toBe(expected.indexOf(key)+1||null);
  }
  db.query("INSERT INTO holds SELECT account_key,'quota',rule_id,? FROM rules WHERE account_key='B'").run(clock.now());
  expect(overview().queue).toEqual(['A']);
  db.exec("DELETE FROM holds WHERE reason='quota'");
  expect(overview().queue).toEqual(['B','A']);
}));

test('a waiting account is not a current account',()=>fixture(async({host,tick,overview,active})=>{
  host.probeReply={outcome:'fail'};await tick(8);
  expect(active()).toEqual([]);
  expect(overview().queue).toHaveLength(2);
  expect(overview().currentKey).toBeNull();
}));

test('分组分别排队、恢复、关闭自动检测并保留另一组巡检',()=>fixture(async({db,tick,host,clock,active,overview,restart,submit})=>{
  const change=command=>changeGroup(db,{expectedRev:appState(db).config_rev,...command},getSettings(db),clock.now());
  for(const [key,name] of [['A','Free'],['B','Plus']]){
    change({action:'create',name});
    change({action:'assign',accountKeys:[key],id:listGroups(db).find(group=>group.name===name).id});
  }
  expect([...overview().accounts.values()].map(row=>row.position)).toEqual([1,1]);
  const free=listGroups(db)[0];
  change({...free,action:'update',enabled:false});
  await tick(8);expect(host.calls).toEqual([['B','probe']]);
  expect(overview().accounts.has('A')).toBe(false);
  change({...free,action:'update',enabled:true});
  await tick(8);expect(active()).toEqual(['A','B']);
  await restart();expect(active()).toEqual(['A','B']);
  host.calls.length=0;await submit();expect(host.calls.map(call=>call[0]).sort()).toEqual(['A','B']);
  host.calls.length=0;change({...free,action:'update',enabled:false});
  clock.advance(30*minute);await tick(8);expect(host.calls).toEqual([['B','probe']]);
}));

test('单个分组读取异常不阻止其他组承接业务，取消等待仍然生效',()=>fixture(async({db,host,clock,engine,tick,active})=>{
  const change=command=>changeGroup(db,{expectedRev:appState(db).config_rev,...command},getSettings(db),clock.now());
  change({action:'create',name:'Independent'});
  change({action:'assign',accountKeys:['A'],id:listGroups(db)[0].id});
  await tick(6);expect(active()).toEqual(['A','B']);
  const reads=[];
  host.eligibility=async row=>{
    reads.push(row.accountKey);
    if(reads.length===1)throw Error('quota_unavailable');
    return host.status;
  };
  const lease=await engine.single.acquire('gpt-test',AbortSignal.timeout(1000));
  expect(new Set(reads)).toEqual(new Set(['A','B']));
  expect(lease.target.accountKey).toBe(reads[1]);lease.release();
  const stop=new AbortController();
  host.eligibility=async()=>{stop.abort(Error('cancelled'));throw Error('offline');};
  await expect(engine.single.acquire('gpt-test',stop.signal)).rejects.toThrow('cancelled');
  expect(engine.single.leases.size).toBe(0);expect(engine.single.waiting).toBe(0);
}));

test('冷启动只测到第一个满血，排队和重启不额外检测',()=>fixture(async({tick,active,host,overview,restart,clock})=>{
  await tick();expect(active()).toEqual(['A']);
  expect(overview().accounts.get('B').position).toBe(1);
  await restart();expect(active()).toEqual(['A']);expect(host.calls).toEqual([['A','probe']]);
  clock.advance(30*minute);await tick();expect(host.calls.map(call=>call[0])).toEqual(['A','A']);
}));

test('全降智暂停，手测失败从完成时重新静置，另一账号先恢复',()=>fixture(async({tick,active,host,clock,submit})=>{
  host.probeReply={outcome:'fail'};await tick(8);expect(active()).toEqual([]);expect(host.calls).toHaveLength(2);
  clock.advance(10*minute);await submit('A');expect(host.calls).toHaveLength(3);
  host.probeReply={outcome:'pass'};clock.advance(5*minute);await tick();expect(active()).toEqual(['B']);
  expect(host.calls.map(call=>call[0])).toEqual(['A','B','A','B']);
}));

test('观察到期不抢占，缺号时优先复测，停用旧账号后才启用',()=>fixture(async({host,tick,submit,active,clock})=>{
  await tick();const probe=host.probeOnce.bind(host);
  host.probeOnce=async account=>{host.probeReply={outcome:account.accountKey==='A'?'fail':'pass'};return probe(account);};
  await submit('A');await tick();expect(active()).toEqual(['B']);
  clock.advance(6*minute);await tick();expect(host.calls).toHaveLength(3);
  host.probeOnce=async account=>{host.probeReply={outcome:account.accountKey==='B'?'fail':'pass'};return probe(account);};
  await submit('B');await tick();expect(active()).toEqual(['A']);expect(host.writes.slice(-2)).toEqual([['B',false],['A',true]]);
},{observationFailureBuckets:2}));

test('单项恢复排队，批量按手动顺序首个通过即切换，退出恢复满血',()=>fixture(async({tick,host,active,submit,save,overview,restart})=>{
  await tick();host.probeReply={outcome:'fail'};await submit('B','probe');host.probeReply={outcome:'pass'};
  await submit('B','probe');expect(active()).toEqual(['A']);expect(overview().accounts.get('B').state).toBe('healthy');
  save({singleOrder:'manual',singleQueue:['B','A']});host.calls.length=0;await submit();await tick();
  expect(host.calls.map(call=>call[0])).toEqual(['B','B']);expect(active()).toEqual(['B']);
  await restart();expect(overview().queue).toEqual(['B','A']);save({singleAccount:false});await tick();expect(active()).toEqual(['A','B']);
},{candy:true}));

for(const mode of ['restart','toggle'])test('空组先核对排在第三位以后的满血账号，恢复后重新计时 '+mode,()=>fixture(async({db,host,engine,save,tick,clock,active,submit,restart,overview})=>{
  for(const key of ['C','D'])host.rows.push({...host.rows[0],accountKey:key,hostId:key,label:key,observedOn:false});
  const rows=await engine.reload();
  selectAccounts(db,appState(db).config_rev,rows.map(row=>row.accountKey),rows,clock.now());
  let full=false;
  host.eligibility=async row=>full && row.accountKey==='D'?{...host.status,quota:{five:{state:'full',used:100},week:{state:'ok'}}}:structuredClone(host.status);
  await submit('D');
  host.probeReply={outcome:'fail'};
  for(const key of ['A','B','C'])await submit(key);
  full=true;clock.advance(2*minute);await tick();
  expect(active()).toEqual(['D']);
  expect(db.query("SELECT reason FROM holds WHERE account_key='D'").get()?.reason).toBe('quota');
  if(mode==='toggle')save({enabled:false});
  clock.advance(300*minute);full=false;host.probeReply={outcome:'pass'};
  host.calls.length=0;host.writes.length=0;
  const reads=[],read=host.eligibility;
  host.eligibility=async row=>{reads.push(row.accountKey);return read(row);};
  if(mode==='toggle'){save({enabled:true});await tick();}else await restart();
  expect(reads[0]).toBe('D');
  expect(host.calls).toEqual([]);
  expect(active()).toEqual(['D']);
  expect(host.writes).toEqual([]);
  const due=clock.now()+30*minute;
  expect(overview().accounts.get('D').nextAt).toBe(due);
  expect(db.query("SELECT finished_at FROM quality_cycles WHERE account_key='D'").get().finished_at).toBeLessThan(clock.now());
  clock.advance(10*minute);await restart();
  expect(overview().accounts.get('D').nextAt).toBe(due);
  clock.advance(due-clock.now()-1);await tick();expect(host.calls).toEqual([]);
  clock.advance(1);await tick();expect(host.calls).toEqual([['D','probe']]);
}));

test('满血候补优先于已到期的观察账号，接替只测一次',()=>fixture(async({host,engine,clock,active,tick,submit,db})=>{
  await tick();await submit('B');
  host.rows.push({...host.rows[0],accountKey:'C',hostId:'C',label:'C',observedOn:false});
  const rows=await engine.reload();selectAccounts(db,appState(db).config_rev,['A','B','C'],rows,clock.now());
  host.probeReply={outcome:'fail'};await submit('C');
  expect(db.query("SELECT failures FROM quality_observations WHERE account_key='C'").get()?.failures).toBe(1);
  host.probeReply={outcome:'pass'};host.calls.length=0;
  clock.advance(31*minute);
  host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{five:{state:'full',used:100},week:{state:'ok'}}}:host.status;
  await tick(8);
  expect(host.calls).toEqual([['B','probe']]);
  expect(active()).toEqual(['B']);
},{observationFailureBuckets:2}));

test('候补额度首次未知，重读后恢复，只在确认可用后检测',()=>fixture(async({host,clock,tick,submit,active})=>{
  await tick();await submit('B');clock.advance(31*minute);
  let reads=0;host.calls.length=0;
  host.eligibility=async row=>{
    if(row.accountKey==='A')return {...host.status,quota:{five:{state:'full'},week:{state:'ok'}}};
    if(++reads===1)return {...host.status,quota:{five:{state:'unknown'},week:{state:'ok'}}};
    return host.status;
  };
  await tick(4);clock.advance(1000);await tick(4);
  expect(active()).toEqual(['B']);expect(host.calls).toEqual([['B','probe']]);
}));

for(const failure of ['拒绝启用','未知','读取异常','周耗尽','固定上限'])test('候补不可用后继续查找，只检测额度可用账号 '+failure,()=>fixture(async({host,clock,tick,submit,active,engine,db})=>{
  await tick();await submit('B');
  host.rows.push({...host.rows[0],accountKey:'C',hostId:'C',label:'ChatGPT C',observedOn:false});
  const rows=await engine.reload();selectAccounts(db,appState(db).config_rev,['A','B','C'],rows,clock.now());
  await submit('C');clock.advance(31*minute);host.calls.length=0;
  const reads=[],attempts=[];
  if(failure==='固定上限')setCap(db,'B',80,clock.now());
  host.eligibility=async row=>{
    reads.push(row.accountKey);
    if(row.accountKey==='A')return {...host.status,quota:{five:{state:'full'},week:{state:'ok'}}};
    if(row.accountKey!=='B')return host.status;
    if(failure==='读取异常')throw Error('quota_unavailable');
    const week=failure==='周耗尽'?'full':failure==='未知'?'unknown':'ok';
    return {...host.status,quota:{five:{state:'ok',used:80},week:{state:week}}};
  };
  const write=host.setRouting.bind(host);
  host.setRouting=async(key,on)=>{
    if(on)attempts.push(key);
    if(key==='B' && on)throw Error('management_http_403');
    return write(key,on);
  };
  await tick(8);
  expect([...new Set(reads)]).toEqual(['A','B','C']);
  expect(attempts).toEqual(failure==='拒绝启用'?['B','C']:['C']);
  expect(active()).toEqual(['C']);expect(host.calls).toEqual(attempts.map(key=>[key,'probe']));
}));

test('满血额度与宿主限流同时恢复，确认解除后直接接替',()=>fixture(async({tick,clock,host,active,restart,submit,db})=>{
  await tick();host.probeReply={outcome:'fail'};await submit('B');
  host.status.cooldown='active';host.status.quota.five.state='full';
  clock.advance(2*minute);await tick();expect(active()).toEqual(['A']);
  expect(db.query("SELECT reason FROM holds WHERE account_key='A' ORDER BY reason").all().map(row=>row.reason)).toEqual(['limit','quota']);
  host.calls.length=0;host.status.quota.five.state='ok';clock.advance(2*minute);await restart();
  expect(active()).toEqual(['A']);expect(host.calls).toEqual([]);
  host.status.cooldown='clear';clock.advance(2*minute);await tick();
  expect(active()).toEqual(['A']);expect(host.calls).toEqual([]);
}));

for(const mode of ['control','gap','gapFull','delayed','restart','retry','reset','exact','before'])test('预检时间边界 '+mode,()=>fixture(async({tick,submit,host,clock,active,db,restart})=>{
  await tick();await submit('B');host.calls.length=0;host.writes.length=0;
  let used=85;
  host.eligibility=async row=>{
    if(row.accountKey!=='A')return host.status;
    const card={readAt:new Date(clock.now()-10000).toISOString(),windows:[{name:'5h',used},{name:'7d',used:10}]};
    return {...host.status,quota:readQuotaCard(card,row,clock.now())};
  };
  if(mode==='retry')host.probeReply={outcome:'unknown'};
  clock.advance(2*minute);await tick(4);
  expect(host.calls).toEqual([['B','probe']]);expect(active()).toEqual(['A']);
  if(mode==='retry'){
    host.probeReply={outcome:'pass'};
    const due=db.query("SELECT next_quality FROM rules WHERE account_key='B'").get().next_quality;
    expect(due-clock.now()).toBe(5*minute);
    clock.advance(due-clock.now()+minute);await tick(6);
    expect(host.calls.length).toBe(2);return;
  }
  if(mode.startsWith('gap')){clock.advance(51000);await tick(1);clock.advance(9000);}else clock.advance(minute);
  if(mode==='gap'||mode==='reset'){if(mode==='reset')used=1;await tick(5);clock.advance(minute);}
  if(mode==='delayed'||mode==='restart')clock.advance(16*minute);
  if(mode==='exact'||mode==='before')clock.advance(14*minute-Number(mode==='before'));
  used=100;await tick(1);
  expect(active()).toEqual(['reset','delayed','restart','exact'].includes(mode)?['A']:['A','B']);
  if(mode==='restart')await restart();else await tick(6);
  expect(active()).toEqual(['B']);
  expect(host.calls.length).toBe(['reset','delayed','restart','exact'].includes(mode)?2:1);
}));

const longRetry={qualityMinutes:2,unknownRetryMinutes:1500,probe:false,candy:true};

test('接近上限与巡检同时到期，先准备候补再巡检当前账号',()=>fixture(async({tick,submit,host,clock,active})=>{
  await tick();await submit('B');host.calls=[];host.writes=[];
  host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{...host.status.quota,five:{state:'ok',used:90}}}:host.status;
  clock.advance(2*minute);await tick(1);
  expect(host.calls).toEqual([['B','candy']]);
  await tick(3);
  expect(host.calls).toEqual([['B','candy'],['A','candy']]);
  expect(active()).toEqual(['A']);expect(host.writes).toEqual([]);
},longRetry));

test('当前账号慢巡检期间按时复查额度，耗尽立即由已预检账号接管',()=>fixture(async({engine,tick,submit,host,clock,active,db})=>{
  await tick();await submit('B');host.calls=[];host.writes=[];
  let used=90;
  host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{...host.status.quota,five:{state:used===100?'full':'ok',used}}}:host.status;
  clock.advance(minute);await tick();
  expect(host.calls).toEqual([['B','candy']]);
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  host.runPinned=async(row,settings,input,instructions,signal)=>{
    started.resolve(signal);
    return release.promise;
  };
  try{
    clock.advance(minute);await engine.tick();
    const signal=await started.promise;
    used=99;clock.advance(5000);await engine.tick();
    expect(signal.aborted).toBe(false);expect(host.writes).toEqual([]);
    used=100;clock.advance(4999);await engine.tick();expect(host.writes).toEqual([]);
    await engine.routeSignal(true);
    expect(signal.aborted).toBe(true);
    expect(active()).toContain('B');
    expect(db.query('SELECT 1 FROM single_exhausted').get()).toBeNull();
  }finally{release.resolve({outcome:'completed',text:'21'});}
  await tick(4);
  expect(active()).toEqual(['B']);expect(host.writes).toEqual([['B',true],['A',false]]);
  expect(db.query("SELECT 1 FROM holds WHERE account_key='A' AND reason='quota'").get()).toBeTruthy();
},longRetry));

for(const result of ['completed','unknown'])test('耗尽时沿用在途预检，等待结果再决定是否复核 '+result,()=>fixture(async({engine,tick,submit,host,clock,active,db})=>{
  await tick();await submit('B');host.calls=[];host.writes=[];
  let used=95;
  host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{...host.status.quota,five:{state:used===100?'full':'ok',used}}}:host.status;
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  host.runPinned=async(row,settings,input,instructions,signal)=>{
    host.calls.push(row.accountKey);started.resolve(signal);
    return host.calls.length===1?release.promise:{outcome:'completed',text:'21'};
  };
  try{
    clock.advance(minute);await engine.tick();
    const signal=await started.promise;
    used=100;clock.advance(1);await engine.routeSignal(true);await engine.tick();await engine.tick();
    expect(signal.aborted).toBe(false);expect(host.calls).toEqual(['B']);expect(host.writes).toEqual([]);
    expect(db.query('SELECT 1 FROM single_exhausted').get()).toBeNull();
  }finally{release.resolve({outcome:result,text:'21'});}
  await tick(6);
  expect(host.calls).toEqual(result==='completed'?['B']:['B','B']);
  expect(active()).toEqual(['B']);expect(host.writes).toEqual([['B',true],['A',false]]);
},longRetry));

test('耗尽时不能取消手动复用的在途巡检',()=>fixture(async({engine,tick,submit,host,clock,active,db})=>{
  await tick();await submit('B');host.writes=[];
  let used=90;
  host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{...host.status.quota,five:{state:used===100?'full':'ok',used}}}:host.status;
  clock.advance(minute);await tick();
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  host.runPinned=async(row,settings,input,instructions,signal)=>{started.resolve(signal);return release.promise;};
  try{
    clock.advance(minute);await engine.tick();
    const signal=await started.promise;
    const {jobIds}=engine.submit({source:'manual',mode:'quality',accountKey:'A',requestId:'shared-check'});
    expect(db.query('SELECT source,state FROM jobs WHERE job_id=?').get(jobIds[0])).toEqual({source:'scheduled',state:'running'});
    used=100;engine.single.rejectQuota('A');await engine.tick();
    expect(signal.aborted).toBe(false);expect(host.writes).toEqual([]);
  }finally{release.resolve({outcome:'completed',text:'21'});}
  await tick(5);
  expect(db.query("SELECT state FROM jobs WHERE request_id='shared-check'").get().state).toBe('done');
  expect(active()).toEqual(['B']);
},longRetry));

for(const disabled of ['A','B'])test('候补预检按候补自己的套餐选择检测项目，关闭检测 '+disabled,()=>fixture(async({engine,tick,submit,host,clock,active,save})=>{
  await tick();await submit('B');host.calls=[];host.writes=[];
  host.rows.find(row=>row.accountKey===disabled).plan='Plus';await engine.reload();
  save({planProfiles:{plus:{model:'gpt-test',effort:'medium',probe:false,candy:false,fingerprint:false}}});
  let used=90;
  host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{...host.status.quota,five:{state:used===100?'full':'ok',used}}}:host.status;
  clock.advance(minute);await tick(3);
  expect(host.calls).toEqual(disabled==='B'?[]:[['B','candy']]);
  expect(active()).toEqual(['A']);expect(host.writes).toEqual([]);
  used=100;clock.advance(1);await engine.routeSignal(true);await tick(4);
  expect(active()).toEqual(['B']);expect(host.calls).toEqual(disabled==='B'?[]:[['B','candy']]);
},longRetry));

test('核对额度时才识别候补套餐，入队前采用最新检测配置',()=>fixture(async({engine,tick,submit,host,clock,active,save,db})=>{
  await tick();await submit('B');host.calls=[];host.writes=[];
  save({planProfiles:{plus:{model:'gpt-test',effort:'medium',probe:false,candy:false,fingerprint:false}}});
  let used=90;
  host.eligibility=async row=>({...host.status,quota:{...host.status.quota,...(row.accountKey==='A'?
    {five:{state:used===100?'full':'ok',used}}:{report:{readAt:clock.now(),plan:'Plus'}})}});
  clock.advance(minute);await tick(3);
  expect(db.query("SELECT tier FROM subscriptions WHERE account_key='B'").get().tier).toBe('plus');
  expect(host.calls).toEqual([]);expect(host.writes).toEqual([]);
  used=100;clock.advance(1);await engine.routeSignal(true);await tick(4);
  expect(active()).toEqual(['B']);expect(host.calls).toEqual([]);
},longRetry));

for(const retry of ['current','standby','both','jump'])test('满血复测等待不阻断额度交接 '+retry,()=>fixture(async({db,tick,submit,host,clock,active,restart})=>{
  await tick();await submit('B');
  host.textReply={outcome:'unknown',code:'transport_error'};
  if(retry!=='current')await submit('B');
  if(retry!=='standby'){clock.advance(2*minute);await tick();}
  const waiting=db.query("SELECT account_key,quality,next_quality FROM quality_cycles JOIN accounts USING(account_key) JOIN rules USING(account_key) WHERE phase='retry' ORDER BY account_key").all();
  expect(waiting.map(row=>row.account_key)).toEqual(retry==='current'?['A']:retry==='standby'?['B']:['A','B']);
  for(const row of waiting){
    expect(row.quality).toBe('healthy');
    expect(row.next_quality-clock.now()).toBeGreaterThan(24*60*minute);
  }
  host.calls=[];host.writes=[];host.textReply={outcome:'completed',text:'21'};
  let used=retry==='jump'?100:80;
  host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{five:{state:used===100?'full':'ok',used},week:{state:'ok'}}}:host.status;
  clock.advance(minute);await tick(1);
  expect(host.calls).toEqual([['B','candy']]);
  expect(db.query('SELECT 1 FROM single_exhausted').get()).toBeNull();
  expect(host.writes).toEqual([]);
  if(retry!=='jump'){
    await restart();
    used=99;clock.advance(minute-1);await tick();
    expect(active()).toEqual(['A']);expect(host.writes).toEqual([]);
    used=100;clock.advance(minute);
  }
  await tick(4);
  expect(host.calls).toEqual([['B','candy']]);expect(active()).toEqual(['B']);
  expect(host.writes).toEqual([['B',true],['A',false]]);
},longRetry));

test('上次交接未判定的满血账号可在新一轮检测，同轮重启不反复测',()=>fixture(async({tick,submit,host,clock,engine,db,active,restart,save})=>{
  await tick();await submit('B');
  host.rows.push({...host.rows[0],accountKey:'C',hostId:'C',label:'C',observedOn:false});
  const rows=await engine.reload();selectAccounts(db,appState(db).config_rev,['A','B','C'],rows,clock.now());
  await submit('C');save({singleOrder:'manual',singleQueue:['A','B','C']});
  const empty=new Set(['A']);
  host.eligibility=async row=>empty.has(row.accountKey)?{...host.status,quota:{five:{state:'full',used:100},week:{state:'ok'}}}:host.status;
  const checks=[];
  host.runPinned=async row=>{
    checks.push(row.accountKey);
    return row.accountKey==='B' && !empty.has('C')?{outcome:'unknown'}:{outcome:'completed',text:'21'};
  };
  clock.advance(minute);await tick(1);await restart();await tick(6);
  expect(active()).toEqual(['C']);expect(checks).toEqual(['B','C']);
  empty.add('C');clock.advance(minute);await tick(6);
  expect(checks).toEqual(['B','C','B']);expect(active()).toEqual(['B']);
},longRetry));

for(const result of ['pass','unknown'])test('唯一候补预检不确定，耗尽只紧急复核一次 '+result,()=>fixture(async({tick,submit,host,clock,active,restart})=>{
  await tick();await submit('B');host.calls.length=0;
  let used=95;
  host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{five:{state:used===100?'full':'ok',used},week:{state:'ok'}}}:host.status;
  host.probeReply={outcome:'unknown'};clock.advance(2*minute);await tick();
  expect(host.calls).toEqual([['B','probe']]);
  await restart();expect(host.calls).toEqual([['B','probe']]);
  host.probeReply={outcome:result};used=100;clock.advance(minute);await tick(12);await restart();
  expect(host.calls).toEqual([['B','probe'],['B','probe']]);
  expect(active()).toEqual(result==='pass'?['B']:['A']);
}));

test('宿主并发未知时有限账号等待，明确无限制仍可放行',()=>fixture(async({engine,host,tick})=>{
  await tick();const adapter=new MagpieHost();let limit=1;
  adapter.json=async path=>{
    if(path.includes('/admin/'))return {providers:[{id:'codex',maxConcurrency:limit}]};
    throw Error('unavailable');
  };
  host.accountConcurrency=adapter.accountConcurrency.bind(adapter);
  const signal=AbortSignal.timeout(300);
  const error=await engine.single.acquire('gpt-test',signal).catch(reason=>reason);
  expect(signal.aborted).toBe(true);expect(error).toBe(signal.reason);
  expect(engine.single.leases.size).toBe(0);
  limit=0;engine.single.reading=null;
  const lease=await engine.single.acquire('gpt-test',AbortSignal.timeout(1000));
  lease.release();
}));

for(const busy of [0,1])test('获取供应商配置耗时超过一秒时丢弃过期并发快照 '+busy,()=>fixture(async({host,engine,tick})=>{
  await tick();const adapter=new MagpieHost();let reads=0;
  adapter.json=async path=>{
    if(path.includes('/admin/')){
      if(reads===1)await Bun.sleep(1100);
      return {providers:[{id:'codex',maxConcurrency:1}]};
    }
    return {data:{'codex@a@example.test':{busy:reads++===0?1-busy:busy,limit:1}}};
  };
  host.accountConcurrency=adapter.accountConcurrency.bind(adapter);
  const signal=AbortSignal.timeout(1900);
  const result=await engine.single.acquire('gpt-test',signal).catch(reason=>reason);
  if(busy){expect(signal.aborted).toBe(true);expect(result).toBe(signal.reason);}
  else{expect(result.target.accountKey).toBe('A');result.release();}
  expect(reads).toBeGreaterThan(1);expect(engine.single.leases.size).toBe(0);
}));

test('并发在两分钟截止后才空闲不能补发',()=>fixture(async({engine,clock,host,tick})=>{
  await tick();let reads=0;
  host.accountConcurrency=async()=>{
    reads++;clock.advance(reads===1?119000:2000);
    return new Map([['A',{used:reads===1?1:0,limit:1}]]);
  };
  await expect(engine.single.acquire('gpt-test',AbortSignal.timeout(3500))).rejects.toThrow('single_not_ready');
  expect(reads).toBe(2);expect(engine.single.leases.size).toBe(0);
}));

test('资格查询期间并发快照过期，需要按新快照判断',()=>fixture(async({host,engine,tick})=>{
  await tick();let reads=0;
  host.accountConcurrency=async()=>new Map([['A',{used:reads++,limit:1}]]);
  host.eligibility=async()=>{engine.single.reading.until=performance.now()-1;return host.status;};
  const lease=await engine.single.acquire('gpt-test',AbortSignal.timeout(350)).catch(()=>null);
  lease?.release();expect(lease).toBeNull();expect(reads).toBeGreaterThan(1);
}));

test('换号时连续读取候补失败仍等待，下次读数恢复后接管',()=>fixture(async({tick,submit,host,clock,active,db})=>{
  await tick();await submit('B');
  let unknown=true;
  host.eligibility=async row=>{
    if(row.accountKey==='A')return {...host.status,quota:{...host.status.quota,five:{state:'full',used:100}}};
    if(unknown)throw Error('timeout');
    return host.status;
  };
  clock.advance(minute);await tick(5);
  expect(active()).toEqual(['A']);
  expect(db.query('SELECT 1 FROM single_exhausted').get()).toBeNull();
  unknown=false;clock.advance(5100);await tick(6);
  expect(active()).toEqual(['B']);
}));

for(const period of ['five','week','month'])test('80% 预检，路由事件复核，耗尽才交接 '+period,()=>fixture(async({engine,tick,submit,host,clock,active})=>{
  await tick();await submit('B');
  host.calls.length=0;host.writes.length=0;
  let used=79;
  host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{...host.status.quota,
    [period]:{state:used===100?'full':'ok',used}}}:host.status;
  clock.advance(2*minute);await tick();
  expect(host.calls).toEqual([]);
  used=80;clock.advance(minute);await tick(8);
  expect(host.calls).toEqual([['B','probe']]);
  expect(host.writes).toEqual([]);expect(active()).toEqual(['A']);
  used=90;clock.advance(minute);await tick(3);
  expect(active()).toEqual(['A']);
  for(const usage of [95,96,99,99.99]){
    used=usage;clock.advance(5000);await tick(6);
    expect(active()).toEqual(['A']);expect(host.writes).toEqual([]);
  }
  used=100;clock.advance(1);await engine.routeSignal(true);await tick(8);
  expect(active()).toEqual(['B']);expect(host.calls).toEqual([['B','probe']]);
  expect(host.writes).toEqual([['B',true],['A',false]]);
}));

for(const scenario of ['fail','unknown','blocked'])test('预检失败或候补失效时跳过该账号 '+scenario,()=>fixture(async({tick,submit,host,clock,active,engine,db,save})=>{
  await tick();await submit('B');
  host.rows.push({...host.rows[0],accountKey:'C',hostId:'C',label:'C',observedOn:false});
  const rows=await engine.reload();
  selectAccounts(db,appState(db).config_rev,['A','B','C'],rows,clock.now());
  await submit('C');save({singleOrder:'manual',singleQueue:['A','B','C']});
  const checks=[];
  let exhausted=false;
  host.eligibility=async row=>{
    if(row.accountKey==='A')return {...host.status,quota:{five:{state:exhausted?'full':'ok',used:exhausted?100:85},week:{state:'ok'}}};
    if(exhausted && row.accountKey==='B' && scenario==='blocked')return {...host.status,login:'required'};
    return host.status;
  };
  host.probeOnce=async row=>{
    checks.push(row.accountKey);
    return {outcome:row.accountKey==='B' && scenario!=='blocked'?scenario:'pass'};
  };
  clock.advance(2*minute);await tick(8);
  expect(active()).toEqual(['A']);expect(checks).toEqual(scenario==='blocked'?['B']:['B','C']);
  exhausted=true;clock.advance(minute);await tick(8);
  expect(active()).toEqual(['C']);expect(checks).toEqual(['B','C']);
}));

test('候补休息期满后可预检，恢复满血且原账号耗尽才接管',()=>fixture(async({tick,host,clock,active,submit})=>{
  await tick();host.probeReply={outcome:'fail'};await submit('B');
  host.calls.length=0;host.probeReply={outcome:'pass'};
  let exhausted=false;
  host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{five:{state:exhausted?'full':'ok',used:exhausted?100:96},week:{state:'ok'}}}:host.status;
  clock.advance(2*minute);await tick(4);
  expect(active()).toEqual(['A']);expect(host.calls).toEqual([]);
  clock.advance(14*minute);await tick(8);
  expect(active()).toEqual(['A']);expect(host.calls).toEqual([['B','probe']]);
  exhausted=true;clock.advance(minute);await tick(6);
  expect(host.calls).toEqual([['B','probe']]);expect(active()).toEqual(['B']);
}));

for(const scenario of ['alsoLow','offline','refused'])test('96% 不尝试启用候补 '+scenario,()=>fixture(async({tick,host,clock,active,submit})=>{
  await tick();await submit('B');host.writes.length=0;
  const attempts=[];
  const original=host.setRouting.bind(host);
  host.setRouting=async(key,on,...args)=>{
    attempts.push([key,on]);
    if(key==='B' && on){
      if(scenario==='refused')throw Error('management_http_400');
      if(scenario==='offline')return;
    }
    return original(key,on,...args);
  };
  host.eligibility=async row=>row.accountKey==='A' || scenario==='alsoLow'?{...host.status,quota:{five:{state:'ok',used:96},week:{state:'ok'}}}:host.status;
  clock.advance(2*minute);await tick(10);
  expect(active()).toEqual(['A']);expect(attempts).toEqual([]);expect(host.writes).toEqual([]);
}));

for(const delay of [1,16])test('固定上限预检待测账号并限制结果有效期 '+delay,()=>fixture(async({tick,host,clock,active,db})=>{
  await tick();host.calls.length=0;
  setCap(db,'A',85,clock.now());
  let used=70;
  host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{five:{state:'ok',used},week:{state:'ok'}}}:host.status;
  await tick(6);
  expect(active()).toEqual(['A']);expect(host.calls).toEqual([['B','probe']]);
  used=84.99;clock.advance(minute);await tick(6);
  expect(active()).toEqual(['A']);
  used=85;clock.advance(delay*minute);await tick(8);
  expect(active()).toEqual(['B']);expect(host.calls.length).toBe(delay===1?1:2);
}));

test('连续两个满血候补不可用时先检查第三个，再决定是否检测降智账号',()=>fixture(async({host,clock,tick,submit,active,engine,db,save})=>{
  await tick();await submit('B');
  for(const key of ['C','D','E'])host.rows.push({...host.rows[0],accountKey:key,hostId:key,label:key,observedOn:false});
  const rows=await engine.reload();selectAccounts(db,appState(db).config_rev,rows.map(row=>row.accountKey),rows,clock.now());
  await submit('C');await submit('D');host.probeReply={outcome:'fail'};await submit('E');
  save({singleOrder:'manual',singleQueue:['A','C','B','D','E']});
  const reads=[];host.calls.length=0;host.probeReply={outcome:'pass'};clock.advance(31*minute);
  host.eligibility=async row=>{
    reads.push(row.accountKey);
    if(row.accountKey==='B')return {...host.status,quota:{five:{state:'not_applicable'},week:{state:'unknown'},month:{state:'full'}}};
    return ['A','C'].includes(row.accountKey)?{...host.status,quota:{five:{state:'full'},week:{state:'ok'}}}:host.status;
  };
  await tick(8);
  expect([...new Set(reads)]).toEqual(['A','C','B','D']);
  expect(active()).toEqual(['D']);expect(host.calls).toEqual([['D','probe']]);
}));

for(const order of [['D','C','B'],['B','D','C'],['C','B','D']])for(const result of ['pass','fail','unknown'])test('额度耗尽后按队列实测候补 '+order.join('')+' '+result,()=>fixture(async({tick,host,engine,db,submit,clock,save,active})=>{
  await tick();await submit('B');
  for(const key of ['C','D'])host.rows.push({...host.rows[0],accountKey:key,hostId:key,label:key,observedOn:false});
  const rows=await engine.reload();selectAccounts(db,appState(db).config_rev,rows.map(row=>row.accountKey),rows,clock.now());
  await submit('C');await submit('D');
  save({singleOrder:'manual',singleQueue:['A',...order]});
  const [empty,first,second]=order,checks=[];
  host.eligibility=async row=>['A',empty].includes(row.accountKey)?{...host.status,quota:{five:{state:'ok'},week:{state:'full',used:100}}}:host.status;
  host.probeOnce=async row=>{
    checks.push(row.accountKey);
    return {outcome:row.accountKey===first?result:'pass'};
  };
  host.writes.length=0;
  clock.advance(2*minute);await tick(12);
  const winner=result==='pass'?first:second;
  expect(checks).toEqual(result==='pass'?[first]:[first,second]);
  expect(active()).toEqual([winner]);
  expect(host.writes).toEqual([[winner,true],['A',false]]);
}));

for(const outcome of ['pass','fail','unknown'])test('额度换号重启不跳过检测、不重用旧满血 '+outcome,async()=>{
  for(const cut of [1,2,3,4])await fixture(async({tick,submit,host,clock,restart,active})=>{
    await tick();await submit('B');
    const trace=[],write=host.setRouting.bind(host);
    host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{five:{state:'full'},week:{state:'ok'}}}:host.status;
    host.probeOnce=async row=>{trace.push([row.accountKey,outcome]);return {outcome};};
    host.setRouting=async(key,on,...args)=>{trace.push([key,on]);return write(key,on,...args);};
    clock.advance(2*minute);await tick(cut);await restart();await tick(6);
    expect(trace).toEqual([['B',outcome],...(outcome==='pass'?[['B',true],['A',false]]:[])]);
    expect(active()).toEqual(outcome==='pass'?['B']:['A']);
  });
});

for(const grouped of [false,true])test('最终启用核对按分组模型识别专属 429 '+grouped,async()=>{
  for(const blocked of [true,false])await fixture(async({tick,host,clock,db,submit,active})=>{
    const model=grouped?'gpt-group':'gpt-test';
    if(grouped){
      const change=command=>changeGroup(db,{expectedRev:appState(db).config_rev,...command},getSettings(db),clock.now());
      change({action:'create',name:'Test',model});
      change({action:'assign',id:listGroups(db)[0].id,accountKeys:['A','B']});
    }
    await tick();await submit('B');host.writes=[];
    const checked=[],read=host.eligibility.bind(host);
    host.providerSnapshot=(row,actual,options)=>{
      const final=!!db.query("SELECT 1 FROM route_actions WHERE account_key='B' AND desired_on=1 AND status='prepared'").get();
      if(final)checked.push([actual,options.refresh]);
      const limit={status:429,model:blocked?model:'another-model',until:new Date(clock.now()+minute).toISOString()};
      return {now:clock.now(),providers:[{id:'codex',off:false,replyHeaders:['x-codex-turn-state'],account:{agent:'codex',logins:[{agent:'codex',user:row.user}]},
        accountRests:{[row.user.toLowerCase()]:final?[limit]:[]}}]};
    };
    host.eligibility=async(row,...args)=>row.accountKey==='A'?{...host.status,quota:{five:{state:'full'},week:{state:'ok'}}}:read(row,...args);
    clock.advance(2*minute);await tick(8);
    expect(checked).toEqual([[model,true]]);
    expect(host.writes).toEqual(blocked?[]:[['B',true],['A',false]]);
    expect(active()).toEqual(blocked?['A']:['B']);
  });
});

for(const delay of [1000,120000])for(const scenario of ['external','lastConflict','denied'])test('额度耗尽与宿主停用交错 '+scenario+' '+delay,()=>fixture(async({engine,clock,tick,active,submit,host})=>{
  await tick();await submit('B');host.calls=[];
  const full={...host.status,quota:{five:{state:'full',used:100},week:{state:'ok'}}};
  engine.updateAccountStatus('A',full);
  host.eligibility=async row=>row.accountKey==='A'?full:host.status;
  const write=host.setRouting.bind(host);
  if(scenario==='external')host.rows[0].observedOn=false;
  else host.setRouting=async(key,on)=>{
    if(key==='A' && !on && !active().includes('B'))throw Error(scenario==='denied'?'management_http_403':'management_http_409');
    return write(key,on);
  };
  clock.advance(delay);
  for(let step=0;step<12;step++){await engine.reload();await tick(1);clock.advance(1000);}
  expect(host.calls).toEqual([['B','probe']]);
  expect(active()).toEqual(['B']);
}));

for(const failure of ['refused','offline','lost'])test('候选未确认在线时保留额度耗尽账号 '+failure,()=>fixture(async({host,tick,submit,clock,active})=>{
  await tick();await submit('B');host.writes=[];
  host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{five:{state:'full'},week:{state:'ok'}}}:host.status;
  const write=host.setRouting.bind(host),read=host.readRouting.bind(host);
  let attempted=false;
  host.setRouting=async(key,on,...args)=>{
    if(key==='B' && on){
      attempted=true;
      if(failure==='refused')throw Error('management_http_400');
      if(failure==='offline')return read(key);
    }
    return write(key,on,...args);
  };
  host.readRouting=async key=>{
    if(attempted && failure==='lost' && key==='B')throw Error('read_failed');
    return read(key);
  };
  clock.advance(2*minute);await tick(8);
  expect(attempted).toBe(true);
  expect(active()).toContain('A');
  expect(host.writes).not.toContainEqual(['A',false]);
}));

test('固定上限达到时切换账号，额度重置后保留手动值',()=>fixture(async({engine,clock,tick,active,submit,db,host})=>{
  await tick();await submit('B');
  setCap(db,'A',85,clock.now());
  const update=used=>engine.updateAccountStatus('A',{quota:{five:{state:'ok',used},week:{state:'ok'}}});
  update(84);await tick();expect(active()).toEqual(['A']);
  update(85);await tick();expect(active()).toEqual(['B']);
  engine.updateAccountStatus('A',host.status);await tick();
  expect(active()).toEqual(['B']);
  expect(readCap(db,'A').cap).toBe(85);
}));

for(const mode of ['quota','manual-off','manual-on'])for(const lost of [true,false])test('满血换号与手动开关回读 '+mode+' lost='+lost,()=>fixture(async({tick,submit,host,db,engine,clock,active})=>{
  await tick();await submit('B');
  const write=host.setRouting.bind(host);
  host.writes.length=0;
  host.setRouting=async(key,on)=>{
    const result=await write(key,on);
    if(lost)throw Error('reply_lost');
    return result;
  };
  const full={...host.status,quota:{five:{state:'full',used:100},week:{state:'ok'}}};
  if(mode==='quota'){
    host.eligibility=async row=>row.accountKey==='A'?full:host.status;
    engine.updateAccountStatus('A',full);
  }else{
    const key=mode==='manual-on'?'B':'A';
    const revision=db.query('SELECT intent_rev FROM accounts WHERE account_key=?').get(key).intent_rev;
    userAction(db,key,key==='B',revision,crypto.randomUUID(),clock.now());
  }
  await tick(6);
  expect(active()).toEqual(['B']);
  expect(host.writes).toEqual(mode==='quota'?[['B',true],['A',false]]:[['A',false],['B',true]]);
  expect(db.query("SELECT count(*) AS total FROM route_actions WHERE status='uncertain'").get().total).toBe(0);
  if(mode==='manual-off')expect(db.query("SELECT manual FROM accounts WHERE account_key='A'").get().manual).toBe('manual_off');
}));

for(const window of ['five','week','month'])test('在用账号旧读数过期，刷新确认用尽后只测有额度候补 '+window,()=>fixture(async({tick,host,submit,clock,active})=>{
  await tick();await submit('B');host.calls.length=0;
  host.eligibility=async(row,model,{refresh})=>{
    if(row.accountKey!=='A')return host.status;
    const period={state:refresh?'full':'unknown',used:refresh?100:null};
    return {...host.status,quota:{...host.status.quota,[window]:period}};
  };
  clock.advance(2*minute);await tick(6);
  expect(active()).toEqual(['B']);
  expect(host.calls).toEqual([['B','probe']]);
}));

for(const delivery of ['ack','readback','reload','restart','sent'])test('单账号写后事件交错：每一步互斥且复核后才能确认 '+delivery,async()=>{
  for(const event of ['ok','language','unit','model','login','quota','cooldown','provider','offline','disable']){
    await fixture(async({db,tick,submit,host,engine,clock,save,active,restart})=>{
      await tick();await submit('B');host.writes=[];
      const write=host.setRouting.bind(host),read=host.readRouting.bind(host);
      const trace=[],reviews=[];
      let applied=false,offline=false;
      const deferred=['reload','restart','sent'].includes(delivery);
      host.readRouting=async key=>{if(offline)throw Error('read_failed');return read(key);};
      host.setRouting=async(key,on,guard)=>{
        if(!guard())throw Error('stale_intent');
        const result=await write(key,on);trace.push(active());
        if(key==='B' && on){
          applied=true;
          if(event==='language')save({language:'en'});
          if(event==='unit')save({tokenUnit:'yi'});
          if(event==='model')save({model:'new-model'});
          if(event==='disable')userAction(db,'B',false,1,crypto.randomUUID(),clock.now());
          offline=deferred;
          if(delivery!=='ack')throw Error('lost');
        }
        return result;
      };
      host.eligibility=async(row,model,options)=>{
        if(row.accountKey!=='B' || !applied)return host.status;
        reviews.push([model,options.refresh]);
        if(event==='offline')throw Error('offline');
        const quota={...host.status.quota,week:{state:'full'}};
        const invalid={login:{login:'required'},quota:{quota},cooldown:{cooldown:'active'},provider:{providerOn:false}};
        return {...host.status,...invalid[event]};
      };
      const {actionId}=userAction(db,'B',true,0,crypto.randomUUID(),clock.now());
      const status=()=>db.query('SELECT status FROM route_actions WHERE action_id=?').get(actionId).status;
      await tick(1);offline=false;
      if(deferred)expect(status()).toBe('uncertain');
      if(delivery==='sent')db.query("UPDATE route_actions SET status='sent',reason_code=NULL WHERE action_id=?").run(actionId);
      if(delivery==='restart' || delivery==='sent')await restart();
      else if(deferred)await engine.reload();
      await tick(8);
      const accepted=['ok','language','unit'].includes(event);
      expect({event,dual:trace.filter(keys=>keys.length>1),active:active(),confirmed:status()==='confirmed'}).toEqual({
        event,dual:[],active:accepted?['B']:['A'],confirmed:accepted});
      expect(host.writes.filter(([key,on])=>key==='B' && on)).toHaveLength(1);
      if(!['model','disable'].includes(event))expect(reviews).toContainEqual(['gpt-test',true]);
      if(!accepted)expect(trace).toEqual([[],['B'],[],['A']]);
    });
  }
});

test('手动切换预检拒绝不可用目标，原账号持续服务且不返回成功',async()=>{
  for(const reason of ['full','week','month','cap','unknown','expired','limit','login','provider','offline']){
    await fixture(async({db,tick,host,clock,submit,active,engine})=>{
      await tick();await submit('B');host.writes=[];host.calls=[];
      const quota=structuredClone(host.status.quota);
      if(reason==='full')quota.five.state='full';
      if(reason==='week' || reason==='month')quota[reason]={state:'full'};
      if(reason==='cap'){setCap(db,'B',80,clock.now());quota.five.used=80;}
      if(reason==='unknown')quota.five.state='unknown';
      if(reason==='expired')quota.report={readAt:clock.now()-minute-1};
      const checks=[];
      host.eligibility=async(row,model,options)=>{
        if(row.accountKey!=='B')return host.status;
        checks.push([model,options.refresh]);
        if(reason==='offline')throw Error('offline');
        return {...host.status,quota,...({limit:{cooldown:'active'},login:{login:'required'},provider:{providerOn:false}})[reason]};
      };
      const revision=db.query("SELECT intent_rev FROM accounts WHERE account_key='B'").get().intent_rev;
      const {actionId}=userAction(db,'B',true,revision,crypto.randomUUID(),clock.now());
      for(let step=0;step<4;step++){
        await tick(1);
        expect({reason,active:active(),writes:host.writes,current:engine.single.current('')}).toEqual({reason,active:['A'],writes:[],current:'A'});
        const {status}=db.query('SELECT status FROM route_actions WHERE action_id=?').get(actionId);
        expect(['refused','conflict']).toContain(status);
      }
      expect(checks[0]).toEqual(['gpt-test',true]);expect(host.calls).toEqual([]);
    });
  }
});

test('手动切换在预检后失效时禁止启用，必要时只恢复原账号',async()=>{
  for(const stage of ['config','intent','before-enable','before-write','after-write'])await fixture(async({db,tick,host,clock,submit,active,save})=>{
    await tick();await submit('B');host.writes=[];
    const write=host.setRouting.bind(host);
    host.eligibility=async row=>{
      if(row.accountKey!=='B')return host.status;
      if(stage==='config')save({model:'gpt-changed'});
      if(stage==='intent')userAction(db,'B',false,1,crypto.randomUUID(),clock.now());
      if(stage==='before-enable' && !active().includes('A'))return {...host.status,cooldown:'active'};
      if(stage==='after-write' && active().includes('B'))return {...host.status,login:'required'};
      return host.status;
    };
    host.setRouting=async(key,on,guard)=>{
      if(stage==='before-write' && key==='A' && !on)setCap(db,'B',50,clock.now());
      if(!guard())throw Error('stale_intent');
      return write(key,on);
    };
    const {actionId}=userAction(db,'B',true,0,crypto.randomUUID(),clock.now());
    await tick(6);
    expect(host.writes).toEqual(stage==='after-write'?[['A',false],['B',true],['B',false],['A',true]]:
      stage==='before-enable'?[['A',false],['A',true]]:[]);
    expect(active()).toEqual(['A']);
    expect(db.query('SELECT status FROM route_actions WHERE action_id=?').get(actionId).status).not.toBe('confirmed');
  });
});

for(const cleared of [true,false])test('旧额度和限流并存，手动启用后以最新核对为准 '+cleared,()=>fixture(async({db,host,clock,tick,submit,active})=>{
  await tick();await submit('B');
  const limited={...host.status,cooldown:'active',quota:{five:{state:'full',used:100},week:{state:'ok'}}};
  host.eligibility=async row=>row.accountKey==='A'?limited:host.status;
  clock.advance(minute);await tick(6);expect(active()).toEqual(['B']);
  host.eligibility=async row=>row.accountKey==='A' && !cleared?{...host.status,cooldown:'active'}:host.status;
  const revision=db.query("SELECT intent_rev FROM accounts WHERE account_key='A'").get().intent_rev;
  userAction(db,'A',true,revision,crypto.randomUUID(),clock.now());
  await tick(6);
  expect(active()).toEqual([cleared?'A':'B']);
  expect(db.query("SELECT reason FROM holds WHERE account_key='A'").all()).toEqual(cleared?[]:[{reason:'limit'}]);
}));

for(const reserve of [false,true])test('换号时手动停用检测中的候补，迟到的通过结果不覆盖用户意图 '+reserve,()=>fixture(async({db,host,engine,clock,tick,submit,active})=>{
  await tick();await submit('B');
  host.rows.push({...host.rows[0],accountKey:'C',hostId:'C',label:'ChatGPT C',observedOn:false});
  const rows=await engine.reload();selectAccounts(db,appState(db).config_rev,['A','B','C'],rows,clock.now());
  await submit('C');host.calls.length=0;host.writes.length=0;
  const write=host.setRouting.bind(host);
  host.setRouting=async(key,on)=>{
    const result=await write(key,on);
    if(reserve && key==='A' && !on && !active().length)host.rows[1].observedOn=true;
    return result;
  };
  host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{five:{state:'full'},week:{state:'ok'}}}:host.status;
  const probe=host.probeOnce.bind(host);
  host.probeOnce=async row=>{
    if(row.accountKey==='B'){
      const revision=db.query("SELECT intent_rev FROM accounts WHERE account_key='B'").get().intent_rev;
      userAction(db,'B',false,revision,crypto.randomUUID(),clock.now());
    }
    return probe(row);
  };
  clock.advance(minute);await tick(10);
  if(reserve)expect(host.writes).toEqual([['C',true],['A',false]]);
  expect(host.calls).toEqual([['B','probe'],['C','probe']]);
  expect(active()).toEqual(['C']);
  expect(host.writes.filter(([,on])=>on)).toEqual([['C',true]]);
  expect(db.query("SELECT manual FROM accounts WHERE account_key='B'").get().manual).toBe('manual_off');
}));

test('满血手动启用后立即复核已恢复的额度，不被旧保护再次关闭',()=>fixture(async({tick,submit,host,db,engine,clock,active})=>{
  await tick();await submit('B');
  const full={...host.status,quota:{five:{state:'full',used:100},week:{state:'ok'}}};
  host.eligibility=async row=>row.accountKey==='A'?full:host.status;
  clock.advance(minute);await tick();expect(active()).toEqual(['B']);
  host.eligibility=async()=>host.status;
  const revision=db.query("SELECT intent_rev FROM accounts WHERE account_key='A'").get().intent_rev;
  userAction(db,'A',true,revision,crypto.randomUUID(),clock.now());
  await tick();expect(active()).toEqual(['A']);
  expect(db.query("SELECT 1 FROM holds WHERE account_key='A' AND reason='quota'").get()).toBeNull();
}));

test('额度触顶立即换到有效满血，额度恢复不抢占，手动启用直接切换',()=>fixture(async({engine,tick,active,host,submit,db})=>{
  await tick();await submit('B');host.calls.length=0;
  engine.updateAccountStatus('A',{quota:{five:{state:'full',used:100},week:{state:'ok'}}});
  await tick();expect(active()).toEqual(['B']);expect(host.calls).toEqual([['B','probe']]);
  engine.updateAccountStatus('A',host.status);await tick();expect(active()).toEqual(['B']);
  const revision=db.query('SELECT intent_rev FROM accounts WHERE account_key=?').get('A').intent_rev;
  userAction(db,'A',true,revision,crypto.randomUUID(),engine.now());await tick();expect(active()).toEqual(['A']);
}));

test('新账号等导入冷却和缺号，首检失败后遵守最低静置',()=>fixture(async({engine,tick,active,host,db,clock})=>{
  await tick();host.rows.push({...host.rows[0],accountKey:'C',hostId:'C',label:'C'});
  const rows=await engine.reload();selectAccounts(db,appState(db).config_rev,['A','B','C'],rows,clock.now());
  await tick();expect(active()).toEqual(['A']);expect(host.calls).toHaveLength(1);
  host.eligibility=async account=>account.accountKey==='C'?host.status:{...host.status,login:'required'};
  host.probeReply={outcome:'fail'};clock.advance(2*minute);await tick();expect(active()).toEqual([]);expect(host.calls).toHaveLength(1);
  clock.advance(3*minute);await tick(6);expect(host.calls.map(call=>call[0])).toEqual(['A','C']);expect(active()).toEqual([]);
},{importCooldownMinutes:5}));

async function importNew({engine,host,db,clock}){
  host.rows.push({...host.rows[0],accountKey:'C',hostId:'C',label:'C',observedOn:true});
  const rows=await engine.reload();
  selectAccounts(db,appState(db).config_rev,['A','B','C'],rows,clock.now());
}

for(const exhausted of [true,false])test('manual import check replaces cooldown, exhausted='+exhausted,()=>fixture(async context=>{
  const {tick,host,clock,submit,db,active,overview}=context;
  await tick();
  await importNew(context);await tick();
  clock.advance(5000);
  if(exhausted)host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{...host.status.quota,five:{state:'full',used:100}}}:host.status;
  await submit('C','probe');
  const finished=clock.now();
  const account=db.query("SELECT * FROM accounts WHERE account_key='C'").get();
  expect(account).toMatchObject({quality:'healthy',import_pending:0,import_ready_at:null});
  if(!exhausted){
    expect(active()).toEqual(['A']);
    clock.advance(minute);
    userAction(db,'C',true,account.intent_rev,crypto.randomUUID(),clock.now());await tick();
  }
  expect(active()).toEqual(['C']);
  const due=overview().accounts.get('C').nextAt;
  expect(due).toBe(finished+30*minute);
  clock.advance(due-clock.now()-1);await tick();
  expect(host.calls.map(call=>call[0])).toEqual(['A','C']);
  if(!exhausted){
    const action=queueAction(db,{key:'B',origin:'auto',enabled:false,revision:0,epoch:context.engine.epoch},clock.now());
    db.query("UPDATE route_actions SET before_on=1,status='uncertain' WHERE action_id=?").run(action);
  }
  clock.advance(1);await tick();
  expect(host.calls.map(call=>call[0])).toEqual(['A','C','C']);
  clock.advance(10*minute);await tick();
  expect(host.calls.map(call=>call[0])).toEqual(['A','C','C']);
},{importCooldownMinutes:40}));

test('import cooldown expires while another account serves without preemption',()=>fixture(async context=>{
  const {tick,host,clock,active,overview}=context;
  await tick();await importNew(context);await tick();
  clock.advance(5*minute-1);await tick();
  expect(host.calls.map(call=>call[0])).toEqual(['A']);
  clock.advance(1);await tick();
  expect(host.calls.map(call=>call[0])).toEqual(['A','C']);
  expect(overview().accounts.get('C').state).toBe('healthy');
  expect(active()).toEqual(['A']);
},{importCooldownMinutes:5}));

for(const reserve of [false,true])test('zero wait checks import immediately, reserve='+reserve,()=>fixture(async context=>{
  const {tick,host,active,engine}=context;
  await tick();
  if(reserve){
    const write=host.setRouting.bind(host);
    host.setRouting=async(key,on)=>{
      await write(key,on);
      if(!active().length)host.rows[2].observedOn=true;
      return host.readRouting(key);
    };
    engine.updateAccountStatus('B',{...host.status,login:'required'});
    engine.updateAccountStatus('A',{...host.status,quota:{...host.status.quota,five:{state:'full',used:100}}});
  }
  await importNew(context);await tick(6);
  expect(host.calls.map(call=>call[0])).toEqual(['A','C']);
  expect(engine.single.current('')).toBe(reserve?'C':'A');
  expect(active()).toEqual([reserve?'C':'A']);
},{importCooldownMinutes:0}));

test('按剩余额度排序，手动顺序持久化',()=>fixture(async({engine,save,overview,restart,active})=>{
  for(const [key,used] of [['A',80],['B',20]])engine.statusByKey.set(key,{quota:{five:{used},week:{used:100-used}}});
  save({singleOrder:'five'});expect(overview().queue).toEqual(['B','A']);
  save({singleOrder:'week'});expect(overview().queue).toEqual(['A','B']);
  save({singleOrder:'manual',singleQueue:['B','A']});await restart();expect(active()).toEqual(['B']);
}));

test('满血复测到期仍可接单，后续自动探针失败取代手动糖果通过',()=>fixture(async({tick,submit,engine,host,clock,db})=>{
  await tick();await submit('A','candy');
  clock.advance(31*minute);
  const lease=await engine.single.acquire('gpt-test',AbortSignal.timeout(1000));
  expect(lease.target.accountKey).toBe('A');lease.release();
  host.probeReply={outcome:'fail'};
  await tick();
  expect(db.query("SELECT quality,observed_on FROM accounts WHERE account_key='A'").get()).toEqual({quality:'degraded',observed_on:0});
  expect(db.query("SELECT failures FROM quality_observations WHERE account_key='A'").get()?.failures).toBe(1);
},{observationFailureBuckets:2}));

for(const outcome of ['pass','fail','cancel'])test('quota exhaustion waits for replacement: '+outcome,()=>fixture(async context=>{
  const {engine,host,db,clock,tick}=context;
  await tick();
  await importNew(context);
  host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{...host.status.quota,five:{state:'full',used:100}}}:host.status;
  const started=Promise.withResolvers(),finish=Promise.withResolvers();
  const checks=[],forwarded=[];
  host.probeOnce=async row=>{
    checks.push(row.accountKey);
    if(row.accountKey==='B')return {outcome:'fail'};
    started.resolve();
    return finish.promise;
  };
  host.forwardConversation=async(row,model,session)=>{forwarded.push([row.accountKey,session]);return new Response('ok');};
  const token=crypto.randomUUID(),stop=new AbortController();
  const request=new Request('http://localhost/v1/responses',{method:'POST',signal:stop.signal,
    headers:{authorization:'Bearer '+token,'x-magpie-session':'same-thread'},body:JSON.stringify({model:'gpt-test'})});
  const pending=admitConversation({engine,host,db,credentials:{key:async()=>token}},request);
  const guard=setTimeout(()=>stop.abort(),3500);
  try{
    await Promise.race([started.promise,pending]);
    expect(checks).toEqual(['B','C']);
    clock.advance(3*minute);
    await Bun.sleep(220);
    expect(engine.single.waiting).toBe(1);
    expect(forwarded).toEqual([]);
    if(outcome==='cancel')stop.abort();
    else finish.resolve({outcome});
    const response=await pending;
    const body=await response.text();
    expect(response.status).toBe(outcome==='pass'?200:503);
    if(outcome==='fail')expect(JSON.parse(body).error.code).toBe('single_no_accounts');
    expect(forwarded).toEqual(outcome==='pass'?[['C','same-thread']]:[]);
    expect(engine.single.waiting).toBe(0);
    expect(engine.single.leases.size).toBe(0);
  }finally{clearTimeout(guard);stop.abort();finish.resolve({outcome:'fail'});await pending;}
}));

test('单纯等待并发空位仍有时间上限，不把满载当成候补耗尽',()=>fixture(async({engine,clock,host,tick})=>{
  await tick();
  host.accountConcurrency=async()=>{
    clock.advance(2*minute);
    return new Map([['A',{used:1,limit:1}]]);
  };
  await expect(engine.single.acquire('gpt-test',AbortSignal.timeout(1500))).rejects.toThrow('single_not_ready');
  expect(engine.single.waiting).toBe(0);
}));

for(const scenario of ['recover','twice','busy','cancel','stream','timeout'])test('入口额度耗尽只在输出前换号一次 '+scenario,()=>fixture(async({tick,engine,host,db,submit})=>{
  await tick();await submit('B');
  const token=crypto.randomUUID();
  const controller=new AbortController();
  const calls=[];
  const body={model:'gpt-test',stream:true,input:'hello'};
  host.forwardConversation=async(target,model,session,payload)=>{
    calls.push([target.accountKey,session,payload]);
    if(scenario==='stream' || calls.length===2 && scenario!=='twice')return new Response('data: ok');
    if(scenario==='cancel')setTimeout(()=>controller.abort(),20);
    if(scenario==='timeout')engine.single.waitForAccount=()=>new Promise(()=>{});
    return Response.json({error:{type:scenario==='busy'?'rate_limit_exceeded':'usage_limit_reached'}},{status:429});
  };
  const response=await admitConversation({engine,host,db,credentials:{key:async()=>token},retryWaitMs:scenario==='timeout'?20:120000},new Request('http://localhost/v1/responses',{
    method:'POST',signal:controller.signal,headers:{authorization:'Bearer '+token,'x-magpie-session':'stable'},body:JSON.stringify(body)}));
  await response.text();
  expect(response.status).toBe(({recover:200,twice:429,busy:429,cancel:503,stream:200,timeout:503})[scenario]);
  expect(calls).toEqual((['recover','twice'].includes(scenario)?['A','B']:['A']).map(key=>[key,'stable',body]));
  expect(engine.single.waiting).toBe(0);
  expect(engine.single.leases.size).toBe(0);
}));

test('五个同时请求按账号上限二排队，流结束后补位',()=>fixture(async({tick,engine,host,db})=>{
  await tick();
  host.accountConcurrency=async()=>new Map([['A',{used:0,limit:2}]]);
  const streams=[];
  host.forwardConversation=async()=>new Response(new ReadableStream({start(controller){streams.push(controller);}}));
  const token=crypto.randomUUID();
  const app={engine,host,db,credentials:{key:async()=>token}};
  const requests=Array.from({length:5},async()=>{
    const response=await admitConversation(app,new Request('http://localhost/v1/responses',{method:'POST',
      headers:{authorization:'Bearer '+token,'x-magpie-session':crypto.randomUUID()},body:JSON.stringify({model:'gpt-test'})}));
    await response.text();return response.status;
  });
  for(let count=0;count<5;count++){
    const expected=Math.min(count+2,5);
    for(let retry=0;retry<50 && (streams.length<expected || engine.single.leases.size>expected-count);retry++)await Bun.sleep(20);
    expect(streams.length).toBe(expected);
    expect(engine.single.leases.size).toBe(expected-count);
    expect(engine.single.waiting).toBe(5-expected);
    streams[count].close();
  }
  expect(await Promise.all(requests)).toEqual([200,200,200,200,200]);
  expect(engine.single.leases.size).toBe(0);
}));
