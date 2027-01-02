import {test,expect} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {appState,getAccount,saveSettings,selectAccounts} from '../src/db/catalog.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {userAction} from '../src/runtime/actions.mjs';
import {FakeClock,FakeHost} from './support/fakes.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {onRequest} from '../src/host/reserve-hooks.mjs';
import {enqueue} from '../src/runtime/queue.mjs';
import * as middleware from '../src/host/reserve-middleware.mjs';
import {MagpieHost} from '../src/host/magpie.mjs';
import {detectionHeaders} from '../src/host/detection-session.mjs';

async function setup(path=':memory:'){
  const db=openStore(path),clock=new FakeClock(),host=new FakeHost(),engine=new Engine(db,host,{now:clock.now});
  const rows=await engine.reload();
  saveSettings(db,appState(db).config_rev,{model:'gpt-test',effort:'medium',probe:true,candy:true,htmlAuto:false},clock.now());
  selectAccounts(db,appState(db).config_rev,['A','B'],rows,clock.now());
  const drain=async()=>{await engine.tick();while(engine.running.size)await Promise.all(engine.running);await engine.tick();};
  return {db,clock,host,engine,drain};
}

test('原生网关在单账号候补检测时等待切换，保底保护仍受钩子预算限制',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'ops-reserve-wait-'));
  const previous=process.env.QUALITY_OPS_DATA_DIR;
  const {db,clock,engine}=await setup(join(directory,'quality.sqlite'));
  process.env.QUALITY_OPS_DATA_DIR=directory;
  try{
    saveSettings(db,appState(db).config_rev,{singleAccount:true},clock.now());
    db.exec('UPDATE accounts SET observed_on=0');
    const body={model:'codex/gpt-test'};
    const options={gatewayTimeoutMs:800};
    expect(await onRequest(body,{options})).toHaveProperty('magpie_quality_reserve',true);
    const pending=onRequest(body,{options:{gatewayTimeoutMs:3000}});
    const grouped=onRequest({model:'group/gpt-sol'},{options:{gatewayTimeoutMs:3000}});
    await Bun.sleep(120);
    db.exec("UPDATE accounts SET observed_on=1 WHERE account_key='B'");
    expect(await pending).toBeUndefined();
    expect(await grouped).toBeUndefined();
    engine.single.choose('','B');
    db.exec("INSERT INTO single_failovers(scope,source_key,started) VALUES ('','B',1)");
    db.exec("UPDATE single_failovers SET started=2");
    expect(await onRequest({model:'group/gpt-sol'},{options:{gatewayTimeoutMs:500}})).toBeUndefined();
    db.exec("UPDATE single_failovers SET started=1");
    let settled=false;
    const switching=onRequest({model:'group/gpt-sol'},{options:{gatewayTimeoutMs:3000}}).finally(()=>{settled=true;});
    await Bun.sleep(120);
    expect(settled).toBe(false);
    db.exec("UPDATE accounts SET observed_on=1 WHERE account_key='A'");
    expect(await switching).toBeUndefined();
    db.exec("DELETE FROM single_failovers; UPDATE accounts SET observed_on=0 WHERE account_key='A'");
    db.query("INSERT INTO holds VALUES('B','quota',NULL,?)").run(clock.now());
    const stop=new AbortController();
    const blocked=onRequest(body,{options:{gatewayTimeoutMs:60000},signal:stop.signal});
    try{
      await Bun.sleep(120);
      db.exec("UPDATE accounts SET observed_on=0, manual='manual_off'");
      await engine.single.plan(Date.now(),null,stop.signal);
      expect(db.query('SELECT 1 FROM single_exhausted').get()).toBeTruthy();
      const result=await Promise.race([blocked,Bun.sleep(600).then(()=>null)]);
      expect(result?.magpie_quality_reserve).toBe(true);
    }finally{stop.abort();await blocked;}
  }finally{
    if(previous===undefined)delete process.env.QUALITY_OPS_DATA_DIR;
    else process.env.QUALITY_OPS_DATA_DIR=previous;
    await engine.stop();db.close();rmSync(directory,{recursive:true,force:true});
  }
});

test('两账号复测都未判定时，原生分组请求等待耗尽接管并在确认后放行',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'ops-quota-switch-'));
  const previous=process.env.QUALITY_OPS_DATA_DIR;
  const {db,clock,host,engine,drain}=await setup(join(directory,'quality.sqlite'));
  const release=Promise.withResolvers(),stop=new AbortController();
  process.env.QUALITY_OPS_DATA_DIR=directory;
  let pending;
  try{
    clock.value=Date.now()-180000;
    saveSettings(db,appState(db).config_rev,{singleAccount:true,probe:false,qualityMinutes:2,unknownRetryMinutes:1500},clock.now());
    await drain();await drain();
    for(const outcome of ['completed','unknown']){
      host.textReply={outcome,text:'21'};
      engine.submit({source:'manual',mode:'quality',accountKey:'B',requestId:crypto.randomUUID()});
      await drain();
    }
    clock.advance(120000);await drain();
    expect(db.query("SELECT account_key FROM accounts JOIN quality_cycles USING(account_key) WHERE phase='retry' AND quality='healthy' ORDER BY account_key").all().map(row=>row.account_key)).toEqual(['A','B']);
    host.calls=[];host.writes=[];
    host.eligibility=async row=>row.accountKey==='A'?{...host.status,quota:{...host.status.quota,five:{state:'full',used:100}}}:host.status;
    host.runPinned=async row=>{host.calls.push(row.accountKey);return release.promise;};
    clock.advance(60000);await engine.tick();
    expect(db.query('SELECT 1 FROM single_exhausted').get()).toBeNull();
    let settled=false;
    pending=onRequest({model:'group/gpt-sol'},{options:{gatewayTimeoutMs:120000},signal:stop.signal}).finally(()=>{settled=true;});
    await Bun.sleep(120);
    clock.value=Date.now();await engine.tick();
    expect(host.calls).toEqual(['B']);expect(host.writes).toEqual([]);
    expect(settled).toBe(false);
    release.resolve({outcome:'completed',text:'21'});
    await drain();await drain();
    expect(host.writes).toEqual([['B',true],['A',false]]);
    expect((await pending)?.magpie_quality_reserve).toBeUndefined();
    expect(host.calls).toEqual(['B']);
  }finally{
    release.resolve({outcome:'unknown'});stop.abort();await pending;
    if(previous===undefined)delete process.env.QUALITY_OPS_DATA_DIR;
    else process.env.QUALITY_OPS_DATA_DIR=previous;
    await engine.stop();db.close();rmSync(directory,{recursive:true,force:true});
  }
});

test('原生候补等待超过 30 秒，遵守五分钟上限和客户端取消',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'ops-budget-'));
  const previous=process.env.QUALITY_OPS_DATA_DIR;
  const {db,clock,engine}=await setup(join(directory,'quality.sqlite'));
  process.env.QUALITY_OPS_DATA_DIR=directory;
  const original=Object.getOwnPropertyDescriptor(performance,'now');
  let elapsed=0;
  try{
    saveSettings(db,appState(db).config_rev,{singleAccount:true},clock.now());
    db.exec('UPDATE accounts SET observed_on=0');
    enqueue(db,{key:'B',mode:'quality',source:'scheduled',dedupe:'budget'},Date.now());
    Object.defineProperty(performance,'now',{configurable:true,value:()=>elapsed});
    for(const scenario of ['gap','switch','timeout','cancel','future']){
      elapsed=0;
      db.exec('DELETE FROM single_exhausted');
      db.query('UPDATE jobs SET due_at=?').run(Date.now()+(scenario==='gap'?60000:0));
      db.exec('UPDATE accounts SET observed_on=0');
      if(scenario==='future')db.query('UPDATE jobs SET due_at=?').run(Date.now()+60000);
      const controller=new AbortController();
      let settled=false;
      const pending=onRequest({model:'gpt-test'},{options:{gatewayTimeoutMs:scenario==='timeout'?600000:scenario==='gap'?60000:300000},signal:controller.signal}).finally(()=>{settled=true;});
      try{
        await Bun.sleep(50);
        if(scenario==='future')db.query('INSERT INTO single_exhausted VALUES(1,?,?)').run(Date.now(),appState(db).routing_rev);
        elapsed=31000;await Bun.sleep(210);
        if(scenario==='gap'){
          expect(settled).toBe(false);
          db.query('UPDATE jobs SET due_at=?').run(Date.now());
          elapsed=58000;await Bun.sleep(150);expect(settled).toBe(false);
          db.exec("UPDATE accounts SET observed_on=1 WHERE account_key='B'");
        }
        expect(settled).toBe(scenario==='future');
        if(scenario==='cancel')controller.abort();
        if(scenario==='timeout')elapsed=299500;
        if(scenario==='switch'){
          elapsed=298000;await Bun.sleep(150);expect(settled).toBe(false);
          db.exec("UPDATE accounts SET observed_on=1 WHERE account_key='B'");
        }
        await Bun.sleep(180);expect(settled).toBe(true);
        expect((await pending)?.magpie_quality_reserve).toBe(['switch','gap'].includes(scenario)?undefined:true);
      }finally{controller.abort();await pending;}
    }
  }finally{
    if(original)Object.defineProperty(performance,'now',original);else delete performance.now;
    if(previous===undefined)delete process.env.QUALITY_OPS_DATA_DIR;else process.env.QUALITY_OPS_DATA_DIR=previous;
    await engine.stop();db.close();rmSync(directory,{recursive:true,force:true});
  }
});

test('原生请求保底期跳过 Codex，放行在途检测，切换后恢复业务',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'ops-reserve-'));
  const previous=process.env.QUALITY_OPS_DATA_DIR;
  const {db,clock,host,engine,drain}=await setup(join(directory,'quality.sqlite'));
  process.env.QUALITY_OPS_DATA_DIR=directory;
  try{
    const body={model:'codex/gpt-test',input:'test'};
    const ctx={state:{},provider:{id:'codex'},reject:status=>status};
    expect(await onRequest(body,ctx)).toBeUndefined();
    db.exec('UPDATE accounts SET import_pending=1');
    expect(await onRequest(body,ctx)).toHaveProperty('magpie_quality_reserve',true);
    db.exec('UPDATE accounts SET import_pending=0');
    const write=host.setRouting.bind(host);
    host.setRouting=async(key,on)=>{
      await write(key,on);
      if(!host.rows.some(row=>row.observedOn))host.rows[1].observedOn=true;
      return host.readRouting(key);
    };
    for(const key of ['A','B'])userAction(db,key,false,0,'off-'+key,clock.now());
    await drain();
    expect(getAccount(db,'B').host_reserve).toBe(1);
    const headers=detectionHeaders();
    ctx.session=headers.session_id;
    const marked=await onRequest(body,ctx);
    expect(middleware.onRequest(marked,ctx)).toEqual(body);
    expect(middleware.onAccount({provider:'codex'},ctx)).toEqual({skip:true});
    expect(middleware.onAccount({provider:'claude'},ctx)).toBeUndefined();
    expect(middleware.onProvider(body,ctx)).toBe(503);
    const pinned=new MagpieHost({detectionStore:db,fetcher:async()=>{
      expect(await onRequest(body,ctx)).toBeUndefined();
      return new Response('ok');
    }});
    await pinned.request('/v1/responses',{method:'POST',pin:'codex/A',headers,body});
    expect(await onRequest(body,ctx)).toHaveProperty('magpie_quality_reserve',true);
    userAction(db,'A',true,getAccount(db,'A').intent_rev,'on-a',clock.now());
    await drain();await drain();
    expect(host.rows.map(row=>row.observedOn)).toEqual([true,false]);
    expect(await onRequest(body,ctx)).toBeUndefined();
  }finally{
    if(previous===undefined)delete process.env.QUALITY_OPS_DATA_DIR;
    else process.env.QUALITY_OPS_DATA_DIR=previous;
    await engine.stop();db.close();rmSync(directory,{recursive:true,force:true});
  }
});

test('宿主随机启用保底账号时不参与自动检测和业务准入',async()=>{
  const {db,clock,host,engine,drain}=await setup();
  try{
    userAction(db,'A',false,getAccount(db,'A').intent_rev,'off-a',clock.now());
    userAction(db,'B',false,getAccount(db,'B').intent_rev,'off-b',clock.now());
    await drain();
    host.rows[1].observedOn=true;
    await engine.reload();
    await engine.reload();
    expect(getAccount(db,'B')).toMatchObject({observed_on:0,host_reserve:1,manual:'manual_off',schedule_suspended:0});
    expect(host.rows[1].observedOn).toBe(true);
    db.query("UPDATE rules SET next_quality=? WHERE account_key='B'").run(clock.now());
    await drain();
    expect(host.calls).toEqual([]);
    expect(db.query("SELECT count(*) AS count FROM jobs WHERE source='scheduled'").get().count).toBe(0);
  }finally{await engine.stop();db.close();}
});

for(const mode of ['手动启用','手动检测','自动检测','暂停时手测','单项通过'])test(mode+'确认替代账号后才关闭保底账号',async()=>{
  const {db,clock,host,engine,drain}=await setup();
  try{
    if(mode==='自动检测'){
      host.probeReply={outcome:'fail'};
      saveSettings(db,appState(db).config_rev,{observationFailureBuckets:1},clock.now());
      engine.submit({source:'manual',accountKey:'A',mode:'probe',requestId:'isolate'});await drain();
      expect(getAccount(db,'A')).toMatchObject({owner:'plugin',observed_on:0});
      host.probeReply={outcome:'pass'};
    }else userAction(db,'A',false,getAccount(db,'A').intent_rev,'off-a',clock.now());
    userAction(db,'B',false,getAccount(db,'B').intent_rev,'off-b',clock.now());
    await drain();host.rows[1].observedOn=true;await engine.reload();
    host.writes.length=0;
    if(mode==='手动启用')userAction(db,'A',true,getAccount(db,'A').intent_rev,'on-a',clock.now());
    if(mode==='暂停时手测')saveSettings(db,appState(db).config_rev,{enabled:false},clock.now());
    if(mode==='手动检测' || mode==='暂停时手测')engine.submit({source:'manual',accountKey:'A',mode:'quality',requestId:'manual'});
    if(mode==='自动检测')clock.advance(30*60000);
    if(mode==='单项通过')engine.submit({source:'manual',accountKey:'A',mode:'probe',requestId:'single-pass'});
    await drain();await drain();await engine.reload();await drain();
    expect(host.writes).toEqual([['A',true],['B',false]]);
    expect(host.rows.map(row=>row.observedOn)).toEqual([true,false]);
    expect(getAccount(db,'B')).toMatchObject({observed_on:0,host_reserve:0,manual:'manual_off'});
    if(mode!=='手动启用')expect(getAccount(db,'A').quality).toBe('healthy');
  }finally{await engine.stop();db.close();}
});

test('重启和重复同步保留隔离与保底状态，切换后维持原有静置',async()=>{
  const {db,clock,host,engine,drain}=await setup();
  let restarted;
  try{
    for(const key of ['A','B'])userAction(db,key,false,0,'off-'+key,clock.now());
    await drain();
    const until=clock.now()+3600000;
    db.query("UPDATE accounts SET quality='degraded',rest_until=? WHERE account_key='B'").run(until);
    db.query("INSERT INTO holds VALUES('B','quality',NULL,?)").run(clock.now());
    host.rows[1].observedOn=true;
    await engine.reload();await engine.stop();
    restarted=new Engine(db,host,{now:clock.now});
    await restarted.reload();await restarted.reload();
    expect(getAccount(db,'B')).toMatchObject({host_reserve:1,observed_on:0,quality:'degraded',rest_until:until});
    userAction(db,'A',true,getAccount(db,'A').intent_rev,'on-a',clock.now());
    await restarted.tick();await restarted.tick();await restarted.reload();
    expect(host.rows.map(row=>row.observedOn)).toEqual([true,false]);
    expect(getAccount(db,'B')).toMatchObject({host_reserve:0,observed_on:0,quality:'degraded',rest_until:until});
    expect(db.query("SELECT reason FROM holds WHERE account_key='B'").get().reason).toBe('quality');
  }finally{await (restarted??engine).stop();db.close();}
});

for(const mode of ['拒绝','撤销','降智','单项未知'])test(mode+'时保留最后一个连接',async()=>{
  const {db,clock,host,engine,drain}=await setup();
  try{
    for(const key of ['A','B'])userAction(db,key,false,0,'off-'+key,clock.now());
    await drain();host.rows[1].observedOn=true;await engine.reload();
    host.writes.length=0;
    if(mode==='拒绝' || mode==='撤销'){
      if(mode==='拒绝')host.setRouting=async()=>{throw Error('management_http_403')};
      userAction(db,'A',true,getAccount(db,'A').intent_rev,'on-a',clock.now());
      await engine.tick();
      if(mode==='撤销')host.rows[0].observedOn=false;
    }else{
      if(mode==='降智')host.probeReply={outcome:'fail'};
      if(mode==='单项未知')host.probeReply={outcome:'unknown'};
      engine.submit({source:'manual',accountKey:'A',mode:'probe',requestId:'probe'});
    }
    await drain();await engine.reload();await drain();
    expect(host.writes).not.toContainEqual(['B',false]);
    expect(host.rows[1].observedOn).toBe(true);
    expect(getAccount(db,'B').host_reserve).toBe(1);
  }finally{await engine.stop();db.close();}
});

test('new import is not misclassified as Magpie fallback',async()=>{
  const {db,clock,host,engine,drain}=await setup();
  try{
    saveSettings(db,appState(db).config_rev,{singleAccount:true,importCooldownMinutes:60},clock.now());
    for(const key of ['A','B'])userAction(db,key,false,getAccount(db,key).intent_rev,'off-new-'+key,clock.now());
    for(let step=0;step<4;step++)await drain();
    expect(host.rows.map(row=>row.observedOn)).toEqual([false,false]);
    host.rows.push({...host.rows[0],accountKey:'C',hostId:'C',user:'c@example.test',label:'ChatGPT C',pin:'codex/C',observedOn:true});
    const rows=await engine.reload();
    selectAccounts(db,appState(db).config_rev,['A','B','C'],rows,clock.now());
    expect(getAccount(db,'C')).toMatchObject({host_reserve:0,import_pending:1});
    for(let step=0;step<4;step++)await drain();
    expect(getAccount(db,'C')).toMatchObject({host_reserve:0,observed_on:0,import_pending:1});
    for(const mode of ['probe','candy']){
      engine.submit({source:'manual',mode,accountKey:'C',requestId:'new-'+mode});
      for(let step=0;step<4;step++)await drain();
    }
    expect(getAccount(db,'C')).toMatchObject({host_reserve:0,observed_on:1,quality:'healthy',import_pending:0});
    expect(host.rows.find(row=>row.accountKey==='C').observedOn).toBe(true);
  }finally{await engine.stop();db.close();}
});

for(const outcome of ['pass','fail','unknown'])test('last import reopened by host: '+outcome,async()=>{
  const {db,clock,host,engine,drain}=await setup();
  try{
    for(const key of ['A','B'])userAction(db,key,false,0,'off-'+key,clock.now());
    await drain();
    saveSettings(db,appState(db).config_rev,{singleAccount:true,importCooldownMinutes:60},clock.now());
    host.rows.push({...host.rows[0],accountKey:'C',hostId:'C',label:'ChatGPT C',pin:'codex/C',observedOn:true});
    const rows=await engine.reload();
    selectAccounts(db,appState(db).config_rev,['A','B','C'],rows,clock.now());
    const write=host.setRouting.bind(host);
    host.setRouting=async(key,on)=>{
      await write(key,on);
      if(!host.rows.some(row=>row.observedOn))host.rows[2].observedOn=true;
      return host.readRouting(key);
    };
    await drain();await engine.reload();
    expect(getAccount(db,'C')).toMatchObject({host_reserve:1,observed_on:0,import_pending:1});
    host.probeReply={outcome};
    engine.submit({source:'manual',accountKey:'C',mode:'probe',requestId:'check-C'});
    await drain();await drain();await engine.reload();
    expect(getAccount(db,'C')).toMatchObject({host_reserve:Number(outcome!=='pass'),observed_on:Number(outcome==='pass')});
    expect(engine.single.current('')).toBe(outcome==='pass'?'C':null);
  }finally{await engine.stop();db.close();}
});

test('reserve account can be manually enabled in single-account mode',async()=>{
  const {db,clock,host,engine,drain}=await setup();
  try{
    saveSettings(db,appState(db).config_rev,{singleAccount:true},clock.now());
    for(const key of ['A','B'])userAction(db,key,false,getAccount(db,key).intent_rev,'off-reserve-'+key,clock.now());
    for(let step=0;step<4;step++)await drain();
    host.rows[1].observedOn=true;
    await engine.reload();
    expect(getAccount(db,'B')).toMatchObject({host_reserve:1,observed_on:0});
    userAction(db,'B',true,getAccount(db,'B').intent_rev,'enable-reserve',clock.now());
    for(let step=0;step<4;step++)await drain();
    expect(getAccount(db,'B')).toMatchObject({host_reserve:0,observed_on:1});
    expect(host.rows.map(row=>row.observedOn)).toEqual([false,true]);
    expect(db.query('SELECT status FROM route_actions WHERE account_key=? AND origin=? AND desired_on=1 ORDER BY rowid DESC LIMIT 1').get('B','user').status).toBe('confirmed');
  }finally{await engine.stop();db.close();}
});

test('paused single-account mode can manually switch to a tested new account',async()=>{
  const {db,clock,host,engine,drain}=await setup();
  try{
    saveSettings(db,appState(db).config_rev,{singleAccount:true,importCooldownMinutes:60},clock.now());
    for(let step=0;step<6;step++)await drain();
    expect(getAccount(db,'A')).toMatchObject({observed_on:1,quality:'healthy'});
    saveSettings(db,appState(db).config_rev,{enabled:false},clock.now());
    host.rows.push({...host.rows[0],accountKey:'C',hostId:'C',user:'c@example.test',label:'ChatGPT C',pin:'codex/C',observedOn:false});
    const rows=await engine.reload();
    selectAccounts(db,appState(db).config_rev,['A','B','C'],rows,clock.now());
    for(let step=0;step<4;step++)await drain();
    expect(getAccount(db,'C')).toMatchObject({observed_on:0,import_pending:1});
    host.probeReply={outcome:'pass'};host.textReply={outcome:'completed',text:'21'};
    for(const mode of ['probe','candy']){
      engine.submit({source:'manual',mode,accountKey:'C',requestId:'paused-switch-'+mode});
      for(let step=0;step<4;step++)await drain();
    }
    expect(getAccount(db,'A').observed_on).toBe(1);
    expect(getAccount(db,'C')).toMatchObject({observed_on:0,quality:'healthy',import_pending:0});
    userAction(db,'C',true,getAccount(db,'C').intent_rev,'enable-paused-C',clock.now());
    for(let step=0;step<6;step++)await drain();
    expect(getAccount(db,'A').observed_on).toBe(0);
    expect(getAccount(db,'C').observed_on).toBe(1);
    expect(host.rows.map(row=>row.observedOn)).toEqual([false,false,true]);
    expect(db.query('SELECT status FROM route_actions WHERE account_key=? AND origin=? AND desired_on=1 ORDER BY rowid DESC LIMIT 1').get('C','user').status).toBe('confirmed');
  }finally{await engine.stop();db.close();}
});
