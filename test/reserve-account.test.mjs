import {test,expect} from 'bun:test';
import {openStore} from '../src/db/open.mjs';
import {appState,getAccount,saveSettings,selectAccounts,getSettings} from '../src/db/catalog.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {userAction} from '../src/runtime/actions.mjs';
import {FakeClock,FakeHost} from './support/fakes.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {onRequest} from '../src/host/reserve-hooks.mjs';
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

test('原生请求保底期跳过 Codex，放行在途检测，切换后恢复业务',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'ops-reserve-'));
  const previous=process.env.QUALITY_OPS_DATA_DIR;
  const {db,clock,host,engine,drain}=await setup(join(directory,'quality.sqlite'));
  process.env.QUALITY_OPS_DATA_DIR=directory;
  try{
    const body={model:'codex/gpt-test',input:'test'};
    const ctx={state:{},provider:{id:'codex'},reject:status=>status};
    expect(await onRequest(body,ctx)).toBeUndefined();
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
    saveSettings(db,appState(db).config_rev,{dynamicWindow:true},clock.now());
    db.exec("UPDATE accounts SET quality='healthy' WHERE account_key='B'");
    expect(engine.window.plan(clock.now(),getSettings(db)).has('B')).toBe(false);
    await expect(engine.window.acquire('new','gpt-test',AbortSignal.timeout(120))).rejects.toThrow();
    expect(host.rows[1].observedOn).toBe(true);
  }finally{await engine.stop();db.close();}
});

for(const mode of ['手动启用','手动检测','自动检测','动态检测','暂停时手测'])test(mode+'确认替代账号后才关闭保底账号',async()=>{
  const {db,clock,host,engine,drain}=await setup();
  try{
    userAction(db,'A',false,getAccount(db,'A').intent_rev,'off-a',clock.now());
    userAction(db,'B',false,getAccount(db,'B').intent_rev,'off-b',clock.now());
    await drain();host.rows[1].observedOn=true;await engine.reload();
    host.writes.length=0;
    if(mode==='手动启用')userAction(db,'A',true,getAccount(db,'A').intent_rev,'on-a',clock.now());
    if(mode==='暂停时手测')saveSettings(db,appState(db).config_rev,{enabled:false},clock.now());
    if(mode==='动态检测')saveSettings(db,appState(db).config_rev,{dynamicWindow:true},clock.now());
    if(mode==='手动检测' || mode==='暂停时手测')engine.submit({source:'manual',accountKey:'A',mode:'quality',requestId:'manual'});
    if(mode==='自动检测')clock.advance(30*60000);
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

for(const mode of ['拒绝','撤销','降智','单项'])test(mode+'时保留最后一个连接',async()=>{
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
      engine.submit({source:'manual',accountKey:'A',mode:'probe',requestId:'probe'});
    }
    await drain();await engine.reload();await drain();
    expect(host.writes).not.toContainEqual(['B',false]);
    expect(host.rows[1].observedOn).toBe(true);
    expect(getAccount(db,'B').host_reserve).toBe(1);
  }finally{await engine.stop();db.close();}
});
