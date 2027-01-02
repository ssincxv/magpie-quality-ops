import {expect,test} from 'bun:test';
import {fingerprintDetector,fingerprintVerdict,runFingerprint} from '../src/domain/fingerprint.mjs';
import {validateSettings} from '../src/domain/settings.mjs';
import {decideRound} from '../src/domain/verdict.mjs';
import {openStore} from '../src/db/open.mjs';
import {fingerprintCatalog,removeFingerprint,syncFingerprintCatalog,updateFingerprints} from '../src/domain/fingerprint.mjs';
import {getSettings,saveSettings,syncAccounts,syncProviderRules} from '../src/db/catalog.mjs';
import {Engine} from '../src/runtime/engine.mjs';
import {readProgress} from '../src/db/progress.mjs';
import {FakeClock,FakeHost} from './support/fakes.mjs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('指纹需要三份有效样本和足够的置信度',()=>{
  const analysis={decision:'scored',used_outputs:3,prediction:'gpt-6-luna',probability:0.95};
  expect(fingerprintVerdict(analysis,'gpt-6-luna',95).outcome).toBe('pass');
  expect(fingerprintVerdict(analysis,'gpt-6-sol',95).outcome).toBe('fail');
  expect(fingerprintVerdict(analysis,'gpt-6-sol',96).outcome).toBe('unknown');
  for(const patch of [{used_outputs:2},{probability:null},{decision:'partial'},{decision:'not_model'}]){
    expect(fingerprintVerdict({...analysis,...patch},'gpt-6-sol',95).outcome).toBe('unknown');
  }
  for(const value of [49,101,85.5,'99'])expect(()=>validateSettings({fingerprintConfidence:value})).toThrow();
  const items=['probe','candy','fingerprint'];
  expect(decideRound('degraded',items,['pass','pass','unknown']).holdsToRelease).toEqual(['quality','baseline']);
  expect(decideRound('healthy',items,['pass','pass','fail']).holdsToAdd).toContain('quality');
});
test('本地移除与恢复可跨重启，移除的目标零请求',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'fingerprint-settings-'));
  const file=join(directory,'test.sqlite');
  let db=openStore(file);
  try{
    const id='gpt-6-luna';
    const enabled=()=>fingerprintCatalog(db).models.find(model=>model.id===id).enabled;
    expect(enabled()).toBe(true);
    removeFingerprint(db,id);
    db.close();db=openStore(file);
    expect(enabled()).toBe(false);
    expect(fingerprintCatalog(db).models.find(model=>model.id===id).status).toBe('excluded');
    expect(await runFingerprint({db,settings:{model:id}})).toMatchObject({code:'fingerprint_removed',wireRequestCount:0});
    expect(()=>removeFingerprint(db,'bad-id')).toThrow();
    const manifest=await Bun.file(new URL(import.meta.resolve('lmfpd-data/bundle.json'))).json();
    await updateFingerprints(db,[id],async()=>Response.json(manifest));
    expect(enabled()).toBe(true);
  }finally{db.close();await rm(directory,{recursive:true,force:true});}
});

test('更新前完整验库，失败保留旧库，成功后保持移除选择',async()=>{
  const db=openStore(':memory:');
  try{
    const manifest=new URL(import.meta.resolve('lmfpd-data/bundle.json'));
    const bank=await Bun.file(manifest).json();
    const previous=structuredClone(bank);
    previous.files['shared_detector.bin'].sha256='0'.repeat(64);
    db.query('INSERT INTO fingerprint_bank VALUES(1,?,?)').run(JSON.stringify(previous),new Uint8Array([1]));
    let corrupt=true;
    const {DEFAULT_DATA_URLS}=await import('lmfpd-sdk');
    const sources=new Set();
    const fetcher=async url=>{
      if(url.endsWith('bundle.json'))return Response.json(bank);
      sources.add(new URL(url).origin);
      if(url.startsWith(DEFAULT_DATA_URLS[0]))throw Error('offline');
      return new Response(corrupt?'broken':Bun.file(new URL('chunks/'+url.split('/').at(-1),manifest)));
    };
    const id=bank.models[1].id;
    const before=removeFingerprint(db,bank.models[0].id);
    expect(()=>updateFingerprints(db,[],fetcher)).toThrow('invalid_fingerprint');
    await expect(updateFingerprints(db,[id],fetcher)).rejects.toThrow();
    expect(fingerprintCatalog(db).models.map(row=>row.enabled)).toEqual(before.models.map(row=>row.enabled));
    expect(db.query('SELECT count(*) AS total FROM fingerprint_versions').get().total).toBe(0);
    corrupt=false;
    const update=updateFingerprints(db,[id],fetcher);
    expect(updateFingerprints(db,[id],fetcher)).toBe(update);
    expect((await update).updated).toBe(true);
    expect(sources.size).toBeGreaterThan(1);
    expect(fingerprintCatalog(db).models[0].enabled).toBe(false);
    expect((await fingerprintDetector(db,id)).detector.builtAt).toBe(bank.built_at);
    expect(fingerprintCatalog(db).models[1].outdated).toBe(false);
    expect(fingerprintCatalog(db).models[2].outdated).toBe(true);
    expect(db.query('SELECT model FROM fingerprint_bindings').all()).toEqual([{model:id}]);
    expect((await updateFingerprints(db,[id],fetcher)).updated).toBe(false);
  }finally{db.close();}
});

test('目录同步只读清单，新模型默认待下载，断网保留目录',async()=>{
  const db=openStore(':memory:');
  try{
    const manifest=await Bun.file(new URL(import.meta.resolve('lmfpd-data/bundle.json'))).json();
    manifest.models.push({...manifest.models[0],id:'new-model',display_name:'New model'});
    manifest.built_at='2030-01-01T00:00:00Z';
    const result=await syncFingerprintCatalog(db,async url=>{
      expect(url.endsWith('bundle.json')).toBe(true);
      return Response.json(manifest);
    });
    expect(result.online).toBe(true);
    expect(result.models.at(-1)).toMatchObject({id:'new-model',enabled:false,status:'missing',available:true});
    const offline=await syncFingerprintCatalog(db,async()=>{throw Error('offline');});
    expect(offline.online).toBe(false);
    expect(offline.models).toEqual(result.models);
    const removed=manifest.models[0].id;
    removeFingerprint(db,removed);
    for(const ids of [['new-model'],[removed,'new-model'],['new-model',removed]]){
      await expect(updateFingerprints(db,ids,async()=>Response.json(manifest))).rejects.toThrow('fingerprint_update_failed');
      expect(fingerprintCatalog(db).models.filter(model=>ids.includes(model.id)).every(model=>!model.enabled)).toBe(true);
    }
  }finally{db.close();}
});

test('同账号串行采样，遇到阻塞和限流停止',async()=>{
  const {models}=await fingerprintDetector();
  expect(models.has('gpt-6-luna')).toBe(true);
  const host=new FakeHost();
  const settings={model:'gpt-6-luna',effort:'medium',fingerprintConfidence:95};
  const options={host,settings,account:host.rows[0],signal:new AbortController().signal,stillCurrent:()=>true,recheck:async()=>null};
  const prompts=[];
  host.runPinned=async(account,plan,prompt)=>{
    expect(account).toBe(options.account);expect(plan).toBe(settings);
    prompts.push(prompt);return {outcome:'completed',text:'21'};
  };
  expect(await runFingerprint(options)).toMatchObject({outcome:'unknown',wireRequestCount:3});
  expect(new Set(prompts).size).toBe(3);
  expect(await runFingerprint({...options,recheck:async()=>'quota_week_full'})).toMatchObject({code:'quota_week_full',wireRequestCount:1});
  host.runPinned=async()=>({outcome:'limit',code:'known_429'});
  expect(await runFingerprint(options)).toMatchObject({outcome:'limit',wireRequestCount:1});
  settings.model='unlisted';
  expect(await runFingerprint(options)).toMatchObject({outcome:'unknown',wireRequestCount:0});
});

for(const state of ['ok','full','unknown'])test('指纹采样中额度过期先刷新，仍不合格则停止 '+state,async()=>{
  const db=openStore(':memory:'),host=new FakeHost(),clock=new FakeClock();
  const engine=new Engine(db,host,{now:clock.now});
  try{
    host.rows[0].models[0].id='gpt-6-luna';
    await engine.reload();
    saveSettings(db,1,{model:'gpt-6-luna',effort:'medium',probe:false,candy:false,fingerprint:true},clock.now());
    let readAt=clock.now(),refreshes=0;
    host.eligibility=async(row,model,{refresh})=>{
      if(refresh){refreshes++;readAt=clock.now();}
      const expired=clock.now()-readAt>60000;
      return {...host.status,quota:{five:{state:expired?'unknown':refreshes?state:'ok'},week:{state:'ok'},report:{readAt}}};
    };
    const send=host.runPinned.bind(host);
    host.runPinned=async(...args)=>{clock.advance(31000);return send(...args);};
    engine.submit({source:'manual',mode:'fingerprint',accountKey:'A',requestId:'quota'});
    engine.fillSlots();await Promise.all(engine.running);
    expect(refreshes).toBe(1);
    expect(host.calls).toEqual(Array(state==='ok'?3:2).fill(['A','fingerprint']));
    const [sample]=JSON.parse(db.query('SELECT evidence_json FROM history').get().evidence_json);
    expect(sample.wireRequestCount).toBe(host.calls.length);
    if(state!=='ok')expect(sample).toMatchObject({outcome:'gate_closed',code:state==='full'?'quota5h_full':'quota_unknown'});
  }finally{await engine.stop();db.close();}
});

test('套餐指纹巡检使用套餐模型作为期望值',async()=>{
  const db=openStore(':memory:'),host=new FakeHost(),clock=new FakeClock();
  host.rows[0].plan='Pro 500';
  host.rows[0].models.push({id:'gpt-6-luna',levels:['high']});
  const engine=new Engine(db,host,{now:clock.now});
  try{
    await engine.reload();
    const profile={model:'gpt-6-luna',effort:'high',probe:false,candy:false,fingerprint:true};
    saveSettings(db,1,{model:'gpt-test',effort:'medium',planProfiles:{pro500:profile}},clock.now());
    engine.submit({source:'manual',mode:'quality',accountKey:'A',requestId:'profile'});
    engine.fillSlots();await Promise.all(engine.running);
    expect(host.calls).toEqual(Array(3).fill(['A','fingerprint']));
    const history=db.query('SELECT model,effort,evidence_json FROM history').get();
    expect(history).toMatchObject({model:profile.model,effort:profile.effort});
    expect(JSON.parse(history.evidence_json)[0].expected).toBe(profile.model);
  }finally{await engine.stop();db.close();}
});

test('指纹自动巡检与手动合并',async()=>{
  const db=openStore(':memory:'),host=new FakeHost(),clock=new FakeClock();
  host.rows=host.rows.slice(0,1);
  host.rows[0].models[0].id='gpt-6-luna';
  const engine=new Engine(db,host,{now:clock.now,syncProviderPool:syncProviderRules});
  try{
    syncAccounts(db,host.rows,'lab');
    expect(getSettings(db).fingerprint).toBe(false);
    saveSettings(db,1,{probe:false,candy:false,fingerprint:true,htmlAuto:false,qualityMinutes:1,model:'gpt-6-luna',effort:'medium'},clock.now());
    syncProviderRules(db,host.rows,clock.now());
    clock.advance(61000);await engine.tick();await Promise.all(engine.running);
    expect(db.query('SELECT source,mode,category FROM history').get()).toEqual({source:'scheduled',mode:'fingerprint',category:'unknown'});
    const submit=requestId=>engine.submit({mode:'fingerprint',source:'manual',accountKey:'A',requestId});
    expect(submit('first').jobIds).toEqual(submit('second').jobIds);
    const pinned=host.runPinned.bind(host),samples=[];
    const progress=requestId=>readProgress(db,null,requestId,engine.jobControllers);
    host.runPinned=async(...args)=>{
      samples.push(progress('second').stage?.samples);
      return pinned(...args);
    };
    await engine.tick();await Promise.all(engine.running);
    expect(samples).toEqual([0,1,2]);
    expect(progress('first').fingerprint).toMatchObject({item:'fingerprint',outcome:'unknown'});
    expect(progress('second').fingerprint).toEqual(progress('first').fingerprint);
    expect(progress('absent').fingerprint).toBeUndefined();
    expect(host.calls).toHaveLength(6);
    expect(db.query("SELECT count(*) AS total FROM attempts WHERE item='fingerprint' AND wire_request_count=3").get().total).toBe(2);
  }finally{await engine.stop();db.close();}
});
