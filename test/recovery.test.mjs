import { test,expect } from 'bun:test';
import { openStore } from '../src/db/open.mjs';
import { selectAccounts,saveSettings,getAccount,getRule,getSettings } from '../src/db/catalog.mjs';
import { Engine } from '../src/runtime/engine.mjs';
import { FakeHost,FakeClock } from './support/fakes.mjs';
import { userAction } from '../src/runtime/actions.mjs';
import { checkUpdate,projectSlug } from '../src/host/releases.mjs';
import {readQuota} from '../src/host/eligibility.mjs';
import manifest from '../package.json';
import {apiHandler} from '../src/http/routes.mjs';

async function lab(action) {
  const db=openStore(':memory:'),clock=new FakeClock(),host=new FakeHost();
  const engine=new Engine(db,host,{now:clock.now});
  try {
    saveSettings(db,1,{probe:false,htmlAuto:false,model:'gpt-test',effort:'medium'});
    selectAccounts(db,2,['A','B'],await engine.reload(),clock.now());
    const drain=async()=>{await engine.tick();await Promise.all(engine.running);await engine.tick();};
    await action({db,clock,host,engine,drain});
  } finally {await engine.stop();db.close();}
}

const firstCandy=Date.parse('2026-12-21T16:13:37+08:00');
const secondCandy=Date.parse('2026-12-21T16:49:38+08:00');

for(const scenario of ['暂停巡检','停用回执丢失','启用回执丢失','宿主已经启用'])test('糖果题完整通过后核实调度 '+scenario,()=>lab(async({db,engine,host,clock,drain})=>{
  clock.advance(firstCandy-clock.now());
  saveSettings(db,3,{qualityMinutes:2,enabled:scenario!=='暂停巡检'},clock.now());
  const write=host.setRouting.bind(host);
  host.setRouting=async(key,on)=>{
    const row=await write(key,on);
    if(scenario===(on?'启用回执丢失':'停用回执丢失'))throw Error('reply_lost');
    return row;
  };
  userAction(db,'A',false,0,'manual-off',clock.now());await drain();
  if(scenario==='宿主已经启用')host.rows[0].observedOn=true;
  for(const time of [firstCandy,secondCandy]){
    clock.advance(time-clock.now());
    engine.submit({source:'manual',accountKey:'A',mode:'candy',requestId:String(time)});
    await drain();await engine.reload();
    expect(host.rows[0].observedOn).toBe(true);
    expect(getAccount(db,'A')).toMatchObject({quality:'healthy',observed_on:1,manual:'auto',owner:'none'});
    expect(db.query("SELECT 1 FROM route_actions WHERE account_key='A' AND status='uncertain'").get()).toBeNull();
  }
  expect(host.writes.filter(([key,on])=>key==='A' && on).length).toBe(scenario==='宿主已经启用'?0:1);
}));

for(const providerOn of [true,false,null])test('糖果通过后重新核对供应商开关 '+providerOn,()=>lab(async({db,engine,host,clock,drain})=>{
  userAction(db,'A',false,0,'disable',clock.now());await drain();
  host.eligibility=async(account,model,options)=>({...host.status,providerOn:options.refresh?providerOn:null});
  engine.submit({source:'manual',accountKey:'A',mode:'candy',requestId:'pass'});await drain();
  expect(host.rows[0].observedOn).toBe(providerOn===true);
  if(providerOn!==true)expect(db.query("SELECT reason_code FROM route_actions WHERE desired_on=1").get()?.reason_code).toBe('restore_blocked');
}));

test('满血巡检到期时标识限流，宿主解除后只补测一轮',()=>lab(async({db,engine,host,clock,drain})=>{
  clock.advance(firstCandy-clock.now());
  saveSettings(db,3,{qualityMinutes:2},clock.now());
  engine.submit({source:'manual',accountKey:'A',mode:'candy',requestId:'candy'});await drain();
  expect(getRule(db,'A').next_quality).toBe(firstCandy+120000);
  host.status.cooldown='active';host.status.until=firstCandy+3600000;
  clock.advance(60000);await drain();
  clock.advance(secondCandy-clock.now());await drain();
  const route=apiHandler({db,engine,host,now:clock.now,sessions:{has:()=>true}},3468);
  const url=new URL('http://127.0.0.1:3468/api/overview');
  const overview=await (await route(new Request(url),url)).json();
  expect(overview.accounts.find(row=>row.accountKey==='A')).toMatchObject({qualityBlocker:'limit',nextQualityAt:null});
  expect(host.calls.filter(([key])=>key==='A')).toHaveLength(1);
  host.status.cooldown='clear';host.status.until=null;
  clock.advance(60000);await drain();await drain();
  expect(host.calls.filter(([key])=>key==='A')).toHaveLength(2);
  expect(getRule(db,'A').next_quality).toBe(clock.now()+120000);
  expect(host.rows[0].observedOn).toBe(true);
}));

test('某个账号额度读取异常不阻塞其他账号的启用和到期巡检',()=>lab(async({db,engine,host,clock,drain})=>{
  clock.advance(firstCandy-clock.now());
  saveSettings(db,3,{qualityMinutes:2},clock.now());
  userAction(db,'A',false,0,'disable',clock.now());await drain();
  host.eligibility=async account=>{
    if(account.accountKey==='B')throw Error('offline');
    return structuredClone(host.status);
  };
  db.exec("UPDATE accounts SET quota_check_at=NULL WHERE account_key='B'");
  engine.submit({source:'manual',accountKey:'A',mode:'candy',requestId:'test'});await drain();
  expect(host.rows[0].observedOn).toBe(true);
  clock.advance(120000);await drain();await drain();
  expect(host.calls.filter(([key])=>key==='A')).toEqual([['A','candy'],['A','candy']]);
}));

test('双额度分别恢复，手动关停对照账号不被插件打开',()=>lab(async({clock,host,db,drain})=>{
  userAction(db,'B',false,0,'user-off',clock.now());await drain();
  host.status.quota={five:{state:'full',resetAt:clock.now()+90000},week:{state:'full',resetAt:clock.now()+150000}};
  clock.advance(60000);await drain();expect(host.writes).toEqual([['B',false],['A',false]]);
  host.status.quota.five={state:'ok'};clock.advance(60000);await drain();expect(getAccount(db,'A').observed_on).toBe(0);
  host.status.quota.week={state:'ok'};clock.advance(60000);await drain();expect(host.writes).toEqual([['B',false],['A',false],['A',true]]);
  expect(host.calls).toHaveLength(0);
}));

test('有额度保护时的手动关停不会被额度恢复撤销，满血后仍能开启',()=>lab(async({clock,host,db,engine,drain})=>{
  const read=host.eligibility.bind(host);
  const healthy=structuredClone(host.status);
  host.eligibility=async account=>account.accountKey==='A'?read(account):healthy;
  db.query("INSERT INTO holds VALUES ('A','quota',?,?)").run(getRule(db,'A').rule_id,clock.now()-1);
  userAction(db,'A',false,0,'held-user-off',clock.now());
  host.status.quota.five={state:'full'};
  await drain();
  expect(getAccount(db,'A')).toMatchObject({observed_on:0,manual:'manual_off',owner:'external'});
  host.status.quota.five={state:'ok'};
  clock.advance(60000);await drain();
  expect(host.writes).toEqual([['A',false]]);
  expect(host.calls).toEqual([]);
  engine.submit({source:'manual',mode:'candy',accountKey:'A',requestId:'held-user-retest'});
  await drain();
  expect(host.writes).toEqual([['A',false],['A',true]]);
}));

test('重启校正旧版误记的手动关停归属，不改动插件自己的关停',()=>lab(async({clock,host,db,engine,drain})=>{
  userAction(db,'A',false,0,'legacy-user-off',clock.now());await drain();
  await engine.stop();
  db.exec("UPDATE accounts SET manual='auto',owner='plugin',observed_on=0");
  host.rows[1].observedOn=false;
  const next=new Engine(db,host,{now:clock.now});
  try{
    expect(getAccount(db,'A')).toMatchObject({observed_on:0,manual:'manual_off',owner:'external'});
    expect(getAccount(db,'B')).toMatchObject({observed_on:0,manual:'auto',owner:'plugin'});
  }finally{await next.stop();}
}));

test('满血检测提交后忽略早先发起的额度复核',()=>lab(async({db,host,engine})=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),read=host.eligibility.bind(host);
  let delayed=false;
  host.eligibility=async account=>{
    if(account.accountKey==='A' && !delayed){delayed=true;entered.resolve();return release.promise;}
    return read(account);
  };
  const tick=engine.tick();
  try{
    await entered.promise;
    engine.submit({source:'manual',mode:'candy',accountKey:'A',requestId:'pass-during-old-quota'});
    engine.fillSlots();await Promise.all(engine.running);
    expect(getAccount(db,'A')).toMatchObject({quality:'healthy',observed_on:1});
  }finally{
    release.resolve({...host.status,quota:{...host.status.quota,five:{state:'full'}}});
    await tick;
  }
  expect(getAccount(db,'A')).toMatchObject({quality:'healthy',observed_on:1});
  expect(db.query("SELECT reason FROM holds WHERE account_key='A'").all()).toEqual([]);
  expect(host.writes).toEqual([]);
}));

test('无关账号的额度复核不阻塞已到期和随后到期的定时检测',()=>lab(async({db,clock,host,engine})=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),read=host.eligibility.bind(host);
  host.eligibility=async account=>{
    if(account.accountKey==='A'){entered.resolve();return release.promise;}
    return read(account);
  };
  db.query("UPDATE rules SET next_quality=? WHERE account_key='B'").run(clock.now());
  const tick=engine.tick();
  try{
    await entered.promise;
    await Promise.all(engine.running);
    expect(host.calls).toEqual([['B','candy']]);
    db.query("UPDATE rules SET next_quality=? WHERE account_key='B'").run(clock.now()+60000);
    clock.advance(60000);await engine.tick();
    await Promise.all(engine.running);
    expect(host.calls).toEqual([['B','candy'],['B','candy']]);
  }finally{release.resolve(host.status);await tick;}
}));

test('迟到的账号列表不能覆盖关停归属，插件关停及外部禁用通过后都恢复',()=>lab(async({db,host,engine,drain})=>{
  host.rows[1].observedOn=false;
  await engine.reload();
  host.textReply={outcome:'completed',text:'18'};
  engine.submit({source:'manual',mode:'candy',accountKey:'A',requestId:'quality-failed'});
  await engine.tick();await Promise.all(engine.running);

  const list=host.listAccounts.bind(host);
  const snapshot=await list(),release=Promise.withResolvers();
  host.listAccounts=()=>release.promise;
  const loading=engine.reload();
  try{
    await engine.tick();
    expect(getAccount(db,'A')).toMatchObject({observed_on:0,owner:'plugin'});
  }finally{release.resolve(snapshot);host.listAccounts=list;await loading;}
  expect(getAccount(db,'A')).toMatchObject({observed_on:0,owner:'plugin',manual:'auto'});
  await engine.reload();
  host.textReply={outcome:'completed',text:'21'};
  for(const key of ['A','B'])engine.submit({source:'manual',mode:'candy',accountKey:key,requestId:`quality-pass-${key}`});
  await drain();
  expect(host.writes).toEqual([['A',false],['A',true],['B',true]]);
  expect(getAccount(db,'B')).toMatchObject({observed_on:1,owner:'none',manual:'auto'});
}));

test('外部禁用复测虽通过，恢复前额度失效则保持禁用',()=>lab(async({db,host,engine,drain})=>{
  host.rows[0].observedOn=false;
  await engine.reload();
  engine.submit({source:'manual',mode:'candy',accountKey:'A',requestId:'pass-then-quota-full'});
  await engine.tick();await Promise.all(engine.running);
  expect(getAccount(db,'A').quality).toBe('healthy');
  host.status.quota.week={state:'full'};
  await drain();
  expect(host.writes).toEqual([]);
  expect(getAccount(db,'A')).toMatchObject({observed_on:0,owner:'external'});
  expect(db.query('SELECT reason_code FROM route_actions WHERE desired_on=1').get().reason_code).toBe('restore_blocked');
}));

test('只有周额度的账号可运行探针，周额度耗尽后停用，新读数恢复后启用',()=>lab(async({engine,host,clock,drain})=>{
  let used=33,readAt=clock.now();
  host.eligibility=async(account,model,{quotaSince=null}={})=>{
    if(account.accountKey!=='A')return host.status;
    const card={provider:'codex',user:account.user,plan:'plus',readAt:new Date(readAt).toISOString(),windows:[{name:'7 days',used}]};
    return {...host.status,quota:readQuota({data:[card]},account,clock.now(),quotaSince)};
  };
  engine.submit({source:'manual',mode:'probe',accountKey:'A',requestId:'weekly-probe'});
  await drain();expect(host.calls).toEqual([['A','probe']]);
  used=100;clock.advance(60000);readAt=clock.now();await drain();
  expect(host.writes).toEqual([['A',false]]);
  used=10;clock.advance(60000);await drain();expect(host.writes).toHaveLength(1);
  clock.advance(60000);readAt=clock.now();await drain();expect(host.writes).toEqual([['A',false],['A',true]]);
}));

test('官方额度提前恢复且宿主解除 429 后不等旧截止时间即自动复测',()=>lab(async({db,engine,host,clock,drain})=>{
  const normal=host.status;
  host.eligibility=async account=>account.accountKey==='A'?structuredClone(host.status):normal;
  host.status={...normal,cooldown:'active',until:clock.now()+3600000,quota:{...normal.quota,five:{state:'full'}}};
  engine.updateAccountStatus('A',host.status);
  await drain();
  expect(getAccount(db,'A').observed_on).toBe(0);
  host.status.quota=normal.quota;
  clock.advance(60000);await drain();
  const checks=()=>host.calls.filter(([key])=>key==='A');
  expect(checks()).toHaveLength(0);
  host.status=normal;
  clock.advance(60000);await drain();
  expect(checks()).toEqual([['A','candy']]);
  expect(getAccount(db,'A').observed_on).toBe(1);
}));

test('429 到期后先复测，静置不会直接恢复调度',()=>lab(async({db,engine,host,clock,drain})=>{
  host.textReply={outcome:'limit',code:'upstream_429'};
  engine.submit({source:'manual',mode:'candy',accountKey:'A',requestId:'limited'});await drain();
  expect(getAccount(db,'A').observed_on).toBe(0);
  host.status.cooldown='unknown';clock.advance(60000);await drain();expect(host.calls).toHaveLength(1);
  host.status.cooldown='clear';host.textReply={outcome:'completed',text:'21'};clock.advance(60000);await drain();
  expect(host.calls).toEqual([['A','candy'],['A','candy']]);expect(host.writes).toEqual([['A',false],['A',true]]);
  expect(getRule(db,'A').next_quality).toBe(clock.now()+1800000);
}));

test('取消选中使尚未执行的自动关闭操作失效',()=>lab(async({db,engine,host,clock,drain})=>{
  host.textReply={outcome:'completed',text:'18'};
  engine.submit({source:'batch',mode:'quality',requestId:'bulk'});await engine.tick();await Promise.all(engine.running);
  selectAccounts(db,3,['B'],host.rows,clock.now());await drain();
  expect(host.writes.some(([key])=>key==='A')).toBe(false);
}));

test('配置真实发行源后才比较版本和生成该仓库的链接',async()=>{
  expect(projectSlug('https://example.test/a/b')).toBeNull();
  const calls=[];
  const result=await checkUpdate('example/ops',async url=>{calls.push(url);return Response.json({tag_name:'v0.2.0'});});
  expect(calls).toEqual(['https://api.github.com/repos/example/ops/releases/latest']);
  expect(result).toMatchObject({status:'update_available',installed:manifest.version,releaseUrl:'https://github.com/example/ops/releases/tag/v0.2.0'});
  for(const tag of ['v0.1.0-alpha.68','v0.1.1','v0.1.2','v0.1.3','v0.1.4','v0.1.5',`v${manifest.version}`]){
    expect((await checkUpdate('example/ops',async()=>Response.json({tag_name:tag}))).status).toBe('up_to_date');
  }
});

test('官方仓库固定，忽略旧自定义源并拒绝修改',()=>{
  const db=openStore(':memory:');
  try{
    const update=db.query('UPDATE app_state SET settings_json=?');
    for(const stored of [{},{repository:''},{repository:'owner/old-release'}]){
      update.run(JSON.stringify(stored));
      expect(getSettings(db).repository).toBe('ssincxv/magpie-quality-ops');
    }
    for(const repository of ['owner/custom-release','',null]){
      expect(()=>saveSettings(db,1,{repository})).toThrow('invalid_setting:repository');
    }
    expect(getSettings(db).repository).toBe('ssincxv/magpie-quality-ops');
  }finally{db.close();}
});

test('GitHub API 限流后读取官方发布页跳转，不接受其他主机或仓库',async()=>{
  const calls=[];
  const check=location=>checkUpdate('example/ops',async(url,options)=>{
    calls.push([url,options.method??'GET',options.redirect]);
    return url.startsWith('https://api.')?new Response(null,{status:403,headers:{'x-ratelimit-remaining':'0'}}):new Response(null,{status:302,headers:{location}});
  });
  expect(await check('/example/ops/releases/tag/v0.2.0')).toMatchObject({status:'update_available',latest:'v0.2.0'});
  expect(calls).toEqual([['https://api.github.com/repos/example/ops/releases/latest','GET','manual'],['https://github.com/example/ops/releases/latest','HEAD','manual']]);
  for(const location of ['https://example.test/example/ops/releases/tag/v0.2.0','/other/ops/releases/tag/v0.2.0']){
    await expect(check(location)).rejects.toThrow('release_rate_limited');
  }
  expect(await check('/example/ops/releases')).toMatchObject({status:'no_release'});
});

test('探针报告多次发送后重启仍禁用探针，糖果题可单独执行',()=>lab(async({db,host,clock,engine,drain})=>{
  host.probeReply={outcome:'invalid_outcome',wireRequestCount:2};
  engine.submit({source:'manual',mode:'probe',accountKey:'A',requestId:'first'});await drain();
  expect(db.query('SELECT result,wire_request_count FROM attempts').get()).toEqual({result:'budget_violation',wire_request_count:2});
  await engine.stop();
  const next=new Engine(db,host,{now:clock.now});
  try {
    await next.reload();
    for(const mode of ['probe','candy']) {
      next.submit({source:'manual',mode,accountKey:'A',requestId:`next-${mode}`});
      await next.tick();await Promise.all(next.running);await next.tick();
    }
    expect(host.calls).toEqual([['A','probe'],['A','candy']]);
  } finally {await next.stop();}
}));

test('停用期间返回的路由读取不能再发出管理写请求',()=>lab(async({db,host,clock,engine})=>{
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  const read=host.readRouting.bind(host);
  host.readRouting=async key=>{entered.resolve();await resume.promise;return read(key);};
  userAction(db,'A',false,0,'stop-in-flight',clock.now());
  const pending=engine.tick();await entered.promise;
  const stopping=engine.stop();resume.resolve();await Promise.all([pending,stopping]);
  expect(host.writes).toEqual([]);
  expect(db.query('SELECT status FROM route_actions').get().status).toBe('cancelled');
}));

test('宿主已写入但回执丢失时重启不重复发送',()=>lab(async({db,host,clock,engine,drain})=>{
  const write=host.setRouting.bind(host);
  host.setRouting=async(key,on)=>{await write(key,on);throw Error('reply_lost');};
  userAction(db,'A',false,0,'lost-ack',clock.now());await drain();
  expect(db.query('SELECT status FROM route_actions').get().status).toBe('uncertain');
  await engine.stop();
  const next=new Engine(db,host,{now:clock.now});
  try {
    await next.reload();await next.tick();
    expect(host.writes).toEqual([['A',false]]);
    expect((await host.readRouting('A')).observedOn).toBe(false);
  } finally {await next.stop();}
}));
