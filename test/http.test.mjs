import { test,expect } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openApplication } from '../src/http/application.mjs';
import { apiHandler } from '../src/http/routes.mjs';
import { openStore } from '../src/db/open.mjs';
import { syncAccounts,saveSettings,syncProviderRules } from '../src/db/catalog.mjs';
import { FakeHost,FakeClock } from './support/fakes.mjs';

test('总览的保护、证据和截图各自按账号取值，删除与同刻排序互不干扰',async()=>{
  const db=openStore(':memory:'),host=new FakeHost(),now=new FakeClock().now;
  try{
    const catalog=host.rows;
    syncAccounts(db,catalog,'lab');
    const route=apiHandler({db,host,now,sessions:{has:()=>true},engine:{catalog,reload:async()=>{},statusByKey:new Map()}},3468);
    const url=new URL('http://localhost:3468/api/overview');
    const reasons=['quota','quality','limit','baseline'];
    db.exec("INSERT INTO deletions VALUES('hidden','history',0,1,5000)");
    const ids=['z','a','b','c'];
    for(const id of ids){
      const time=id==='z'?1:2;
      db.query(`INSERT INTO history(run_id,account_key,label,started_at,finished_at,source,mode,model,effort,category,before_quality,after_quality,action_status,evidence_json)
        VALUES(?,'A','fixture',1,?,'manual',?,'test','high','pass','pending','healthy','none',?)`).run(id,time,id==='c'?'html':'probe',JSON.stringify([id]));
      db.query(`INSERT INTO pictures(picture_id,account_key,captured_at,source,model,effort,width,height,webp,animation,preview_html)
        VALUES(?,'A',?,'manual','test','high',1,1,x'00',?,?)`).run(id,time,id==='b'?new Uint8Array(12):null,id==='c'?'test':null);
    }
    const latest=(hidden,html)=>['c','b','a','z'].find(id=>(html || id!=='c') && !(hidden & (1<<ids.indexOf(id))));
    for(let mask=0;mask<16;mask++){
      const selected=reasons.filter((_,index)=>mask & (1<<index));
      db.exec('DELETE FROM holds');
      for(const reason of selected)db.query("INSERT INTO holds(account_key,reason,since_at) VALUES('A',?,1)").run(reason);
      for(const [index,id] of ids.entries()){
        db.query('UPDATE history SET deleted_by=? WHERE run_id=?').run(mask & (1<<index)?'hidden':null,id);
        db.query('UPDATE pictures SET deleted_by=? WHERE picture_id=?').run(mask & (1<<index)?null:'hidden',id);
      }
      const evidence=latest(mask,false),pic=latest(15-mask,true);
      const response=await route(new Request(url),url);
      expect(response.status).toBe(200);
      expect((await response.json()).accounts).toMatchObject([
        {accountKey:'A',holds:selected.sort(),latestEvidence:evidence?[evidence]:[],beforeQuality:evidence?'pending':null,
          latestPictureId:pic??null,latestPictureAt:pic?(pic==='z'?1:2):null,latestPictureNative:pic==='c',latestPictureAnimated:pic==='b'},
        {accountKey:'B',holds:[],latestEvidence:[],latestPictureId:null,latestPictureNative:false,latestPictureAnimated:false},
      ]);
    }
  }finally{db.close()}
});

test('总览用当前修订中最新的启用动作，同毫秒按插入顺序，缺失观察和上限时保留默认值',async()=>{
  const db=openStore(':memory:'),host=new FakeHost(),now=new FakeClock().now;
  try{
    const catalog=host.rows.map(account=>({...account,observedOn:false}));
    syncAccounts(db,catalog,'lab');
    syncProviderRules(db,catalog,now());
    const route=apiHandler({db,host,now,sessions:{has:()=>true},engine:{catalog,reload:async()=>{},statusByKey:new Map(),window:{waiters:new Set()}}},3468);
    const url=new URL('http://127.0.0.1:3468/api/overview');
    const add=db.query(`INSERT INTO route_actions(action_id,account_key,origin,desired_on,intent_rev,worker_epoch,status,created_at,reason_code)
      VALUES (?,'A','auto',?,?,1,'refused',?,?)`);
    db.exec(`INSERT INTO quality_observations(account_key,started_at,bucket_ms,last_bucket,failures,next_at) VALUES ('A',10,60000,0,1,60010);
      INSERT INTO stability_caps VALUES ('A',70,'manual',10,NULL,'manual');`);
    const cases=[{on:0,rev:0,time:3},{on:1,rev:1,time:3},{on:1,rev:0,time:1},{on:1,rev:0,time:2},{on:1,rev:0,time:2}];
    for(let seed=0;seed<cases.length;seed++){
      db.exec('DELETE FROM route_actions');
      const sequence=cases.slice(seed).concat(cases.slice(0,seed));
      for(const [index,{on,rev,time}] of sequence.entries())add.run(String(index),on,rev,time,String(index));
      for(const rev of [0,1,2])for(const on of [0,1,null]){
        db.query("UPDATE accounts SET observed_on=?,intent_rev=? WHERE account_key='A'").run(on,rev);
        const expected=sequence.map((action,index)=>({...action,index})).filter(action=>action.on===1 && action.rev===rev)
          .sort((left,right)=>right.time-left.time || right.index-left.index)[0];
        const response=await route(new Request(url),url);
        expect(response.status).toBe(200);
        expect((await response.json()).accounts).toMatchObject([
          {accountKey:'A',routing:on===0 && expected?{status:'refused',reason:String(expected.index)}:null,
            observation:{failures:1,next_at:60010},nextQualityAt:60010,usageCap:{percent:70,source:'manual',reason:'manual'}},
          {accountKey:'B',routing:null,observation:null,usageCap:{percent:100,source:'default',reason:null}},
        ]);
      }
    }
  }finally{db.close();}
});

test('总览优先显示观察复测，暂停分组后取消时间提示',async()=>{
  const db=openStore(':memory:'),host=new FakeHost(),clock=new FakeClock();
  try{
    const catalog=host.rows.slice(0,1);
    syncAccounts(db,catalog,'lab');
    saveSettings(db,1,{model:'gpt-test',effort:'medium'},clock.now());
    syncProviderRules(db,catalog,clock.now());
    const due=clock.now()+60000;
    db.query("INSERT INTO quality_observations(account_key,started_at,bucket_ms,last_bucket,failures,next_at) VALUES ('A',?,60000,0,1,?)").run(clock.now(),due);
    const window={roles:()=>new Map(),waiters:new Set(),slots:new Map()};
    const route=apiHandler({db,host,now:clock.now,sessions:{has:()=>true},engine:{catalog,reload:async()=>{},statusByKey:new Map(),window}},3468);
    const url=new URL('http://127.0.0.1:3468/api/overview');
    const overview=async()=>await (await route(new Request(url),url)).json();
    const first=await overview();
    expect(first.accounts[0].nextQualityAt).toBe(due);
    expect(first.nextQualityAt).toBe(due);
    saveSettings(db,first.configRev,{ungroupedEnabled:false},clock.now());
    const paused=await overview();
    expect(paused.nextQualityAt).toBeNull();
    expect(paused.accounts[0].nextQualityAt).toBeNull();
    expect(paused.accounts[0].observation.failures).toBe(1);
  }finally{db.close();}
});

test('账号 TPS 仅用更新的有效测量覆盖，路由追踪为空和服务重启后仍可回读',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'quality-tps-')),host=new FakeHost(),clock=new FakeClock();
  const values=new Map(),store={get:async key=>values.get(key),set:async(key,value)=>values.set(key,value)};
  const start=()=>openApplication({directory,host,store,now:clock.now,render:null});
  let app=start();
  let activity=new Map();
  host.accountActivity=async()=>activity;
  const overview=async()=>{
    const route=apiHandler(app,3468),url=new URL('http://127.0.0.1:3468/api/overview');
    const response=await route(new Request(url,{headers:{'x-quality-session':app.sessions.issue().token}}),url);
    expect(response.status).toBe(200);
    return (await response.json()).accounts;
  };
  const initial={model:'gpt-first',at:clock.now()-3000,tps:42.5},latest={model:'gpt-latest',at:clock.now()-1000,tps:64.2};
  try{
    activity.set('A',{display:{model:'gpt-running',at:clock.now(),tps:null,running:true},measurement:initial});
    expect(await overview()).toMatchObject([{accountKey:'A',lastSpeed:initial,activity:{model:'gpt-running',running:true}},{accountKey:'B',lastSpeed:null}]);
    activity.set('A',{display:{...latest,running:false},measurement:latest});
    expect((await overview())[0].lastSpeed).toEqual(latest);
    activity.set('A',{display:{...initial,running:false},measurement:initial});
    expect((await overview())[0].lastSpeed).toEqual(latest);
    activity.set('A',{display:{model:'gpt-no-timing',at:clock.now(),tps:null,running:false},measurement:null});
    expect((await overview())[0].lastSpeed).toEqual(latest);
    activity.clear();
    expect((await overview())[0]).toMatchObject({activity:null,lastSpeed:latest});
    host.rows[0].observedOn=false;
    app.engine.updateAccountStatus('A',{login:'required'});
    expect((await overview())[0]).toMatchObject({observedOn:false,login:'required',lastSpeed:latest});
    await app.close();app=null;
    app=start();
    expect((await overview())[0]).toMatchObject({activity:null,lastSpeed:latest});
    expect(app.db.query('SELECT count(*) AS count FROM account_speeds').get().count).toBe(1);
  }finally{await app?.close();}
});

test('沙箱预检、网关密钥连接、总览和设置修订在同一条 API 路径生效',async()=>{
  const values=new Map();
  const store={get:async name=>values.get(name),set:async(name,value)=>values.set(name,value),remove:async name=>values.delete(name)};
  const clock=new FakeClock();
  const directory=mkdtempSync(join(tmpdir(),'quality-http-'));
  const app=openApplication({directory,store,host:new FakeHost(),now:clock.now});
  try {
    expect(()=>openApplication({directory,store,host:new FakeHost()})).toThrow();
    const route=apiHandler(app,3468);
    async function call(path,method='GET',body=null,headers={}) {
      const url=new URL(`http://127.0.0.1:3468/api/${path}`);
      const request=new Request(url,{method,headers:{origin:'null','content-type':'application/json',...headers},body:body ? JSON.stringify(body):undefined});
      return route(request,url);
    }
    expect((await call('overview')).status).toBe(401);
    expect((await call('gateway-load')).status).toBe(401);
    expect((await call('ticket-setup/enable','POST',{confirmed:true})).status).toBe(401);
    expect((await call('ticket-setup/restore','POST',{confirmed:true})).status).toBe(401);
    expect((await call('accounts/A/concurrency','PUT',{limit:2})).status).toBe(401);
    expect((await call('overview','OPTIONS',null,{'access-control-request-method':'GET','access-control-request-headers':'x-quality-session'})).status).toBe(204);
    expect((await call('overview','GET',null,{origin:'https://example.org'})).status).toBe(403);
    const gatewayKey=crypto.randomUUID();
    const replacementKey=crypto.randomUUID();
    let acceptedKey=gatewayKey;
    const seen=[];
    app.host.verifyManagementKey=async input=>{
      seen.push(input);
      if(input!==acceptedKey) throw Error('gateway_management_required');
    };
    expect(await (await call('pair','POST',{code:'0123456789abcdef'})).json()).toMatchObject({error:{code:'invalid_pair_method'}});
    expect((await call('pair','POST',{code:'0123456789abcdef',gatewayKey})).status).toBe(422);
    expect((await call('pair','POST',{gatewayKey:'invalid-test-key'})).status).toBe(403);
    expect(values.has('shared-gateway')).toBe(false);
    const linked=await (await call('pair','POST',{gatewayKey})).json();
    expect((await call('overview','GET',null,{'x-quality-session':linked.token})).status).toBe(200);
    expect(values.get('shared-gateway')).toBe(gatewayKey);
    expect(seen).toEqual(['invalid-test-key',gatewayKey]);
    expect((await call('connect','POST',{pageAccess:'missing'})).status).toBe(401);
    values.delete('shared-gateway');
    let {token}=linked;
    expect(token.length).toBe(64);
    let headers={'x-quality-session':token};
    const openedGitHub=[];
    app.openGitHubLink=async url=>openedGitHub.push(url);
    expect((await call('github/open','POST',{target:'project'})).status).toBe(401);
    expect((await call('github/open','POST',{target:'https://example.test'},headers)).status).toBe(422);
    expect(await (await call('page-call','POST',{path:'github/open',method:'POST',session:token,body:{target:'project'}},{'content-type':'text/plain'})).json()).toEqual({url:'https://github.com/ssincxv/magpie-quality-ops'});
    expect(openedGitHub).toEqual(['https://github.com/ssincxv/magpie-quality-ops']);
    const concurrencyWrites=[];
    app.host.setAccountConcurrency=async(key,limit)=>{concurrencyWrites.push([key,limit]);return {used:0,limit:limit??5,override:limit};};
    for(const tooHigh of [1001,-1,2.5,'2',undefined])expect((await call('accounts/A/concurrency','PUT',{limit:tooHigh},headers)).status).toBe(422);
    expect(await (await call('accounts/A/concurrency','PUT',{limit:0},headers)).json()).toEqual({used:0,limit:0,override:0});
    const inherited=await call('page-call','POST',{path:'accounts/A/concurrency',method:'PUT',session:token,body:{limit:null}},{'content-type':'text/plain'});
    expect(await inherited.json()).toEqual({used:0,limit:5,override:null});
    expect(concurrencyWrites).toEqual([['A',0],['A',null]]);
    let configured=false;
    app.host.ticketStatus=async()=>({state:configured?'enabled':'missing'});
    app.host.configureTicketHeader=async enabled=>{configured=enabled;return app.host.ticketStatus();};
    expect(await (await call('ticket-setup','GET',null,headers)).json()).toEqual({state:'missing'});
    expect((await call('ticket-setup/enable','POST',{},headers)).status).toBe(422);
    expect(configured).toBe(false);
    expect(await (await call('ticket-setup/enable','POST',{confirmed:true},headers)).json()).toEqual({state:'enabled'});
    expect((await call('ticket-setup/restore','POST',{},headers)).status).toBe(422);
    expect(configured).toBe(true);
    expect(await (await call('ticket-setup/restore','POST',{confirmed:true},headers)).json()).toEqual({state:'missing'});
    await store.set('gateway','previous-inference');await store.set('admin','previous-management');
    expect(await app.credentials.key('gateway')).toBe('previous-inference');
    expect(await app.credentials.key('admin')).toBe('previous-management');
    const commandsBefore=app.db.query('SELECT count(*) AS n FROM commands').get().n;
    for(const [path,method,body] of [['credentials/gateway/reveal','POST',{}],['credentials/gateway/status','GET',null],['credentials/gateway','PUT',{key:replacementKey}]]){
      for(const response of [await call(path,method,body),await call(path,method,body,headers),
        await call('page-call','POST',{path,method,session:token,body},{'content-type':'text/plain'})]){
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({error:{code:'not_found',message:'not_found'}});
      }
    }
    await store.set('shared-gateway',gatewayKey);
    const listAccounts=app.host.listAccounts.bind(app.host);
    app.host.listAccounts=async()=>{throw Error('offline');};
    expect(await (await call('overview','GET',null,headers)).json()).toMatchObject({online:false});
    app.host.listAccounts=async()=>{throw Error('gateway_http_403');};
    expect(await (await call('overview','GET',null,headers)).json()).toMatchObject({online:false});
    acceptedKey=replacementKey;
    const denied=await call('overview','GET',null,headers);
    expect(denied.status).toBe(401);
    expect(await denied.json()).toMatchObject({error:{code:'pair_required'}});
    expect(app.sessions.has(token)).toBe(false);
    expect(await app.credentials.key('admin')).toBe(gatewayKey);
    app.host.listAccounts=listAccounts;
    expect((await call('pair','POST',{gatewayKey:' '})).status).toBe(422);
    const originalSet=store.set;
    store.set=async()=>{throw Error(replacementKey);};
    const failure=await call('pair','POST',{gatewayKey:replacementKey});
    expect(failure.status).toBe(503);expect(await failure.text()).not.toContain(replacementKey);
    store.set=originalSet;
    expect(await app.credentials.key('gateway')).toBe(gatewayKey);
    const paired=await call('pair','POST',{gatewayKey:replacementKey});
    expect(paired.status).toBe(200);
    const session=await paired.json();token=session.token;headers={'x-quality-session':token};
    expect(JSON.stringify(session)).not.toContain(replacementKey);
    expect(await app.credentials.key('gateway')).toBe(replacementKey);expect(await app.credentials.key('admin')).toBe(replacementKey);
    expect(app.db.query('SELECT count(*) AS n FROM commands').get().n).toBe(commandsBefore);
    const overview=await (await call('overview','GET',null,headers)).json();
    expect(JSON.stringify(overview)).not.toContain(replacementKey);
    expect(overview.accounts).toHaveLength(2);
    expect(overview.selectedKeys.sort()).toEqual(['A','B']);
    const snapshot=Promise.withResolvers();
    let reads=0;
    app.host.gatewayLoad=async()=>{reads++;return snapshot.promise;};
    const requests=[call('gateway-load','GET',null,headers),call('gateway-load','GET',null,headers)];
    snapshot.resolve({A:3,B:0});
    for(const reply of await Promise.all(requests))expect(await reply.json()).toEqual({A:3,B:0});
    expect(reads).toBe(1);
    app.host.gatewayLoad=async()=>({A:0,B:null});
    expect(await (await call('gateway-load','GET',null,headers)).json()).toEqual({A:0,B:null});
    const mutation={requestId:'save',expectedRev:overview.configRev,patch:{qualityMinutes:2,htmlAuto:true,htmlMinutes:45}};
    expect((await call('settings','PATCH',mutation,headers)).status).toBe(200);
    expect((await call('settings','PATCH',mutation,headers)).status).toBe(200);
    expect((await call('settings','PATCH',{...mutation,requestId:'stale'},headers)).status).toBe(409);
    app.host.rows[0].observedOn=false;
    await app.engine.reload();
    const check=await call('runs','POST',{source:'manual',mode:'quality',accountKey:'A',requestId:'manual-history'},headers);
    expect(check.status).toBe(202);
    await Promise.all(app.engine.running);
    app.host.status.quota.week={state:'full'};
    await app.engine.tick();
    const filtered=await (await call('history?source=manual','GET',null,headers)).json();
    expect(filtered.items).toMatchObject([{account_key:'A',mode:'probe+candy',category:'pass'}]);
    expect((await (await call('history?source=scheduled','GET',null,headers)).json()).total).toBe(0);
    const refreshed=await (await call('overview','GET',null,headers)).json();
    expect(refreshed.accounts.find(account=>account.accountKey==='A')).toMatchObject({quality:'healthy',observedOn:false,routing:{status:'conflict',reason:'restore_blocked'}});
    expect((await call('settings','PATCH',{requestId:'pause-quality',expectedRev:refreshed.configRev,patch:{enabled:false}},headers)).status).toBe(200);
    const paused=await (await call('overview','GET',null,headers)).json();
    expect(paused.online).toBe(true);expect(paused.accounts).toHaveLength(2);
    expect(paused.accounts.find(account=>account.accountKey==='A')).toMatchObject({lastTestAt:clock.now(),nextHtmlAt:clock.now()+45*60000});
    app.host.refreshQuotaForDisplay=async()=>({login:'ok',quota:{...app.host.status.quota,report:{readAt:clock.now(),resets:{count:1}}}});
    expect(await (await call('accounts/B/quota','POST',{},headers)).json()).toMatchObject({login:'ok',resetCredits:{count:1}});
    const spent=[];
    app.host.useReset=async account=>spent.push(account.accountKey);
    expect(await (await call('accounts/B/reset','POST',{confirmed:true,requestId:'use-while-paused'},headers)).json()).toEqual({code:'reset',refreshed:false});
    expect(spent).toEqual(['B']);
    app.host.status.quota.week={state:'ok'};
    const eligibility=app.host.eligibility.bind(app.host);
    app.host.eligibility=async(...args)=>{
      const snapshot=await eligibility(...args);
      snapshot.quota.report={readAt:clock.now(),windows:[]};
      return snapshot;
    };
    app.engine.render=async()=>null;
    for(const mode of ['probe','candy']){
      expect((await call('runs','POST',{source:'manual',mode,accountKey:'B',requestId:`paused-${mode}`},headers)).status).toBe(202);
      await Promise.all(app.engine.running);
      expect(app.host.calls).toContainEqual(['B',mode]);
    }
    clock.advance(1000);
    expect((await call('runs','POST',{source:'manual',mode:'html',accountKey:'B',requestId:'html-while-paused'},headers)).status).toBe(202);
    await Promise.all(app.engine.running);
    expect(app.host.calls).toContainEqual(['B','html']);
    const afterHtml=await call('overview','GET',null,headers);
    expect(afterHtml.headers.get('Cache-Control')).toBe('no-store');
    const htmlOverview=await afterHtml.json();
    const manualFinished=clock.now(),htmlInterval=45*60000;
    expect(htmlOverview.accounts.find(account=>account.accountKey==='B')).toMatchObject({lastTestAt:manualFinished,nextHtmlAt:manualFinished+htmlInterval});
    clock.advance(htmlInterval-1000);
    const rendering=Promise.withResolvers();
    app.engine.render=()=>rendering.promise;
    app.engine.schedule(clock.now());
    const scheduledAccount=async()=>(await (await call('overview','GET',null,headers)).json()).accounts.find(account=>account.accountKey==='A');
    expect(await scheduledAccount()).toMatchObject({htmlAutoState:'queued',nextHtmlAt:clock.now()+htmlInterval});
    expect(app.db.query("SELECT 1 FROM jobs WHERE account_key='B' AND mode='html' AND source='scheduled'").get()).toBeNull();
    app.engine.fillSlots();
    try{
      expect(await scheduledAccount()).toMatchObject({htmlAutoState:'running'});
      const automatic=app.db.query("SELECT job_id FROM jobs WHERE account_key='A' AND mode='html' AND source='scheduled' AND state='running'").get();
      const attached=await call('runs','POST',{source:'manual',mode:'html',accountKey:'A',requestId:'html-joins-running'},headers);
      expect(attached.status).toBe(202);
      expect(await attached.json()).toMatchObject({jobIds:[automatic.job_id]});
      expect(await scheduledAccount()).toMatchObject({htmlAutoState:'running',activeManualModes:['html']});
      const joinedProgress=await call('run-progress?requestId=html-joins-running','GET',null,headers);
      expect(await joinedProgress.json()).toMatchObject({total:1,running:1,queued:0});
      clock.advance(2*60000);
    }
    finally{rendering.resolve(null);await Promise.all(app.engine.running);}
    expect(await scheduledAccount()).toMatchObject({htmlAutoState:null,lastTestAt:clock.now(),nextHtmlAt:clock.now()+htmlInterval});
    clock.advance(htmlInterval);
    app.engine.schedule(clock.now());
    const queued=app.db.query("SELECT job_id FROM jobs WHERE account_key='A' AND mode='html' AND source='scheduled' AND state='queued'").get();
    expect(queued).not.toBeNull();
    const promoted=await call('runs','POST',{source:'manual',mode:'html',accountKey:'A',requestId:'html-promotes-queued'},headers);
    expect(promoted.status).toBe(202);
    expect(await promoted.json()).toMatchObject({jobIds:[queued.job_id]});
    await Promise.all(app.engine.running);
    expect(app.db.query('SELECT state,source FROM jobs WHERE job_id=?').get(queued.job_id)).toEqual({state:'done',source:'manual'});
    expect(app.host.calls.filter(([key,item])=>key==='A' && item==='html')).toHaveLength(2);
    expect(await scheduledAccount()).toMatchObject({htmlAutoState:null,lastTestAt:clock.now(),nextHtmlAt:clock.now()+htmlInterval});
    const lastHtmlB=(await (await call('overview','GET',null,headers)).json()).accounts.find(account=>account.accountKey==='B').lastTestAt;
    expect((await call('settings','PATCH',{requestId:'disable-html',expectedRev:htmlOverview.configRev,patch:{htmlAuto:false}},headers)).status).toBe(200);
    expect((await (await call('overview','GET',null,headers)).json()).accounts.find(account=>account.accountKey==='B')).toMatchObject({lastTestAt:lastHtmlB,nextHtmlAt:null});
    clock.advance(9*3600000);expect((await call('overview','GET',null,headers)).status).toBe(401);
  } finally {await app.close();}
});
