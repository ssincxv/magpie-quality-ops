import {test,expect} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {appState,getSettings,saveSettings,selectAccounts} from '../src/db/catalog.mjs';
import {changeGroup,listGroups} from '../src/db/groups.mjs';
import {readCap,setCap} from '../src/db/stability.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {queueAction,userAction} from '../src/runtime/actions.mjs';
import {admitConversation} from '../src/http/admission.mjs';
import {FakeClock,FakeHost} from './support/fakes.mjs';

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

for(const code of ['transport_error','request_timeout','model_unavailable','probe_no_first_ticket'])test('P1 在用账号区分临时探针故障与缺票 '+code,()=>fixture(async({tick,host,clock,db,active})=>{
  await tick();host.calls=[];host.writes=[];
  host.probeReply={outcome:'unknown',code};clock.advance(30*minute);await tick();
  const holds=db.query("SELECT reason FROM holds WHERE account_key='A'").all();
  if(code==='probe_no_first_ticket'){
    expect(holds).toEqual([{reason:'baseline'}]);expect(active()).not.toContain('A');return;
  }
  expect(holds).toEqual([]);expect(host.writes).toEqual([]);expect(active()).toEqual(['A']);
  host.probeReply={outcome:'pass'};clock.advance(5*minute);await tick();
  expect(host.calls).toEqual([['A','probe'],['A','probe']]);
}));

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
  expect(active()).toEqual([]);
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
  expect(host.writes).toEqual([['D',true]]);
  const due=clock.now()+30*minute;
  expect(overview().accounts.get('D').nextAt).toBe(due);
  expect(db.query("SELECT finished_at FROM quality_cycles WHERE account_key='D'").get().finished_at).toBeLessThan(clock.now());
  clock.advance(10*minute);await restart();
  expect(overview().accounts.get('D').nextAt).toBe(due);
  clock.advance(due-clock.now()-1);await tick();expect(host.calls).toEqual([]);
  clock.advance(1);await tick();expect(host.calls).toEqual([['D','probe']]);
}));

test('满血候补优先于已到期的观察账号，接替后不会立即复测',()=>fixture(async({host,engine,clock,active,tick,submit,db})=>{
  await tick();await submit('B');
  host.rows.push({...host.rows[0],accountKey:'C',hostId:'C',label:'C',observedOn:false});
  const rows=await engine.reload();selectAccounts(db,appState(db).config_rev,['A','B','C'],rows,clock.now());
  host.probeReply={outcome:'fail'};await submit('C');
  expect(db.query("SELECT failures FROM quality_observations WHERE account_key='C'").get()?.failures).toBe(1);
  host.probeReply={outcome:'pass'};host.calls.length=0;
  clock.advance(31*minute);
  host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{five:{state:'full',used:100},week:{state:'ok'}}}:host.status;
  await tick(8);
  expect(host.calls).toEqual([]);
  expect(active()).toEqual(['B']);
},{observationFailureBuckets:2}));

test('候补额度首次未知，重读后恢复，不消耗质量检测',()=>fixture(async({host,clock,tick,submit,active})=>{
  await tick();await submit('B');clock.advance(31*minute);
  let reads=0;host.calls.length=0;
  host.eligibility=async row=>{
    if(row.accountKey==='A')return {...host.status,quota:{five:{state:'full'},week:{state:'ok'}}};
    if(++reads===1)return {...host.status,quota:{five:{state:'unknown'},week:{state:'ok'}}};
    return host.status;
  };
  await tick(4);clock.advance(1000);await tick(4);
  expect(active()).toEqual(['B']);expect(host.calls).toEqual([]);
}));

for(const failure of ['拒绝启用','未知','读取异常','周耗尽','固定上限'])test('候补不可用后继续查找，不重测 '+failure,()=>fixture(async({host,clock,tick,submit,active,engine,db})=>{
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
  expect(active()).toEqual(['C']);expect(host.calls).toEqual([]);
}));

test('满血额度与宿主限流同时恢复，确认解除后直接接替',()=>fixture(async({tick,clock,host,active,restart,submit,db})=>{
  await tick();host.probeReply={outcome:'fail'};await submit('B');
  host.status.cooldown='active';host.status.quota.five.state='full';
  clock.advance(2*minute);await tick();expect(active()).toEqual([]);
  expect(db.query("SELECT reason FROM holds WHERE account_key='A' ORDER BY reason").all().map(row=>row.reason)).toEqual(['limit','quota']);
  host.calls.length=0;host.status.quota.five.state='ok';clock.advance(2*minute);await restart();
  expect(active()).toEqual([]);expect(host.calls).toEqual([]);
  host.status.cooldown='clear';clock.advance(2*minute);await tick();
  expect(active()).toEqual(['A']);expect(host.calls).toEqual([]);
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
  expect(active()).toEqual(['D']);expect(host.calls).toEqual([]);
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

test('额度触顶立即换到有效满血，额度恢复不抢占，手动启用直接切换',()=>fixture(async({engine,tick,active,host,submit,db})=>{
  await tick();await submit('B');host.calls.length=0;
  engine.updateAccountStatus('A',{quota:{five:{state:'full',used:100},week:{state:'ok'}}});
  await tick();expect(active()).toEqual(['B']);expect(host.calls).toHaveLength(0);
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
