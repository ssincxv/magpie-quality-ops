import {resetTrials,trialReport} from '../db/quota-trials.mjs';
import { appState,getSettings,saveSettings } from '../db/catalog.mjs';
import { clearKind,hideBatch,listHistory,listPictures,prunePictures,storeAccountSpeeds,undoBatch } from '../db/records.mjs';
import { once,onceWithState } from '../runtime/queue.mjs';
import { userAction } from '../runtime/actions.mjs';
import { checkUpdate,openGitHubLink,repositoryLink } from '../host/releases.mjs';
import {modelIssue,tierKey} from '../domain/settings.mjs';
import { changeGroup,listGroups,qualityAccountKeys,profileModel,resolvePlan,accountPlan } from '../db/groups.mjs';
import {readProgress} from '../db/progress.mjs';
import {maxAccountConcurrency} from '../host/magpie.mjs';
import {inAccountHours} from '../domain/account-schedule.mjs';
import {setCap} from '../db/stability.mjs';
import {fingerprintCatalog,syncFingerprintCatalog,removeFingerprint,updateFingerprints} from '../domain/fingerprint.mjs';

const routes = [
  ['run-progress','GET'],['gateway-load','GET'],
  ['quota-comparison','GET'],
  ['monitor','GET'],['monitor/run','POST'],
  ['groups','POST'],
  ['fingerprint/models','GET'],['fingerprint/selection','PATCH'],['fingerprint/update','POST'],
  ['pair','POST'],['connect','POST'], ['overview','GET'],['updates','GET'],['settings','PATCH'],['runs','POST'],['history','GET'],
  ['github/open','POST'],
  ['ticket-setup','GET'],['ticket-setup/enable','POST'],['ticket-setup/restore','POST'],
  ['accounts/[^/]+/quota','POST'],
  ['accounts/[^/]+/reset','POST'],
  ['accounts/[^/]+/concurrency','PUT'],
  ['accounts/[^/]+/usage-cap','PUT'],
  ['accounts/[^/]+/warmup','PUT'],
  ['pictures','GET'],['deletions','POST'],['clear','POST'],['jobs/[^/]+','GET'],['actions/[^/]+','GET'],
  ['accounts/[^/]+/routing','POST'],['pictures/[^/]+','GET'],['deletions/[^/]+/undo','POST'],['selection-uploads/[\\w-]+/\\d+','PUT'],
].map(([pattern,method])=>[new RegExp(`^/api/${pattern}$`),method]);

const errorStatus = code => code==='pair_limited' ? 429 : code==='gateway_key_rejected' ? 401 : ['gateway_management_required','quota_reset_unauthorized'].includes(code) ? 403 : code==='undo_expired' ? 410
  : code.endsWith('conflict') || ['group_paused','outside_account_hours','import_quality_pending'].includes(code) ? 409 : code==='not_found' || code==='account_unavailable' ? 404
  : code.startsWith('invalid_') ? 422 : 503;
const numeric=(params,field,fallback)=>params.has(field) ? Number(params.get(field)):fallback;

async function readCommand(request) {
  const limit=65536;
  if(Number(request.headers.get('content-length'))>limit)throw Error('command_too_large');
  const reader=request.body?.getReader();
  if(!reader)throw Error('invalid_json');
  const chunks=[];
  let size=0;
  for(;;){
    const {value,done}=await reader.read();
    if(done)break;
    size+=value.length;
    if(size>limit){await reader.cancel();throw Error('command_too_large');}
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks,size).toString('utf8'));
}

export function apiHandler(app,port,pageAccess) {
  const {db,engine,now}=app;
  const uploads=new Map();
  const resetting=new Set();
  let pendingLoad;
  let lastGitHubOpen=-Infinity;
  return async function handle(request,url) {
    const path=url.pathname;
    const method=routes.find(([regex])=>regex.test(path))?.[1];
    const origin=request.headers.get('origin');
    const origins=['null',`http://127.0.0.1:${port}`,`http://localhost:${port}`];
    const headers=new Headers({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Vary':'Origin'});
    const json=(data,status=200)=>Response.json(data,{status,headers});
    const fail=(code,status)=>json({error:{code,message:code}},status);
    const badBody=error=>error.message==='command_too_large'?fail(error.message,413):fail('invalid_json',400);
    if(origin && !origins.includes(origin)) return fail('forbidden_origin',403);
    if(origin) headers.set('Access-Control-Allow-Origin',origin);
    if(path==='/api/page-call') {
      if(request.method!=='POST' || request.headers.get('content-type')?.split(';')[0]!=='text/plain')return fail('invalid_envelope',415);
      let call;
      try {call=await readCommand(request);}catch(error){return badBody(error);}
      if(!call || typeof call.path!=='string' || !/^[a-z][a-z0-9/-]*(?:\?[^#\r\n]*)?$/i.test(call.path)
        || !['GET','POST','PUT','PATCH'].includes(call.method))return fail('invalid_envelope',400);
      const endpoint=new URL(`/api/${call.path}`,url.origin);
      if(!routes.some(([pattern,allowed])=>pattern.test(endpoint.pathname) && allowed===call.method))return fail('not_found',404);
      const forwarded=new Headers({'content-type':'application/json'});
      if(origin)forwarded.set('origin',origin);
      if(typeof call.session==='string') forwarded.set('x-quality-session',call.session);
      const inner=new Request(endpoint,{method:call.method,headers:forwarded,body:call.method==='GET'?undefined:JSON.stringify(call.body??{})});
      return handle(inner,endpoint);
    }
    if(!method) return fail('not_found',404);
    if(request.method==='OPTIONS') {
      if(!origin || request.headers.get('access-control-request-method')!==method) return fail('forbidden_method',403);
      const asked=(request.headers.get('access-control-request-headers') ?? '').toLowerCase().split(',').map(value=>value.trim()).filter(Boolean);
      if(asked.some(name=>!['content-type','x-quality-session'].includes(name))) return fail('forbidden_header',403);
      headers.set('Access-Control-Allow-Methods',method);
      headers.set('Access-Control-Allow-Headers','Content-Type, X-Quality-Session');
      return new Response(null,{status:204,headers});
    }
    if(request.method!==method) return fail('method_not_allowed',405);
    const session=request.headers.get('x-quality-session');
    if(!['/api/pair','/api/connect'].includes(path) && !app.sessions.has(session)) return fail('pair_required',401);
    let body={};
    if(method!=='GET') {
      if(request.headers.get('content-type')?.split(';')[0]!=='application/json') return fail('invalid_content_type',415);
      try {body=await readCommand(request);}catch(error){return badBody(error);}
      if(!body || typeof body!=='object' || Array.isArray(body)) return fail('invalid_json',400);
    }
    const params=url.searchParams;
    const command=operation=>once(db,body.requestId,{path,body},now(),operation);
    const segments=path.split('/');
    try {
      if(path==='/api/pair'){
        if(Object.hasOwn(body,'code'))return fail('invalid_pair_method',422);
        return json(await app.sessions.pair(body.gatewayKey));
      }
      if(path==='/api/connect'){
        if(!pageAccess?.verify(body.pageAccess))return fail('pair_required',401);
        const key=await app.credentials.key('admin');
        if(!key)return fail('pair_required',401);
        await app.host.verifyManagementKey(key);
        return json(app.sessions.issue());
      }
      if(path==='/api/gateway-load'){
        if(!engine.catalog.length || !app.host.gatewayLoad)return json({});
        pendingLoad??=app.host.gatewayLoad(engine.catalog).finally(()=>{pendingLoad=null;});
        return json(await pendingLoad);
      }
      if(path==='/api/updates') return json(await checkUpdate(getSettings(db).repository));
      if(path==='/api/quota-comparison')return json({...trialReport(db,now()),storageError:!!app.host.trialError});
      if(path==='/api/monitor')return json(engine.monitor.detail(params.get('accountKey')));
      if(path==='/api/monitor/run')return json(command(()=>engine.monitor.start(body.accountKey,body.kind)),202);
      if(path==='/api/fingerprint/models')return json(params.has('sync')?await syncFingerprintCatalog(db):fingerprintCatalog(db));
      if(path==='/api/fingerprint/selection')return json(removeFingerprint(db,body.id));
      if(path==='/api/fingerprint/update')return json(await updateFingerprints(db,body.ids));
      if(path==='/api/github/open'){
        const url=repositoryLink(getSettings(db).repository,body.target??null);
        const time=now();
        if(time-lastGitHubOpen<1000)return json({url});
        lastGitHubOpen=time;
        await (app.openGitHubLink??openGitHubLink)(url);
        return json({url});
      }
      if(path==='/api/groups'){
        const result=command(()=>changeGroup(db,body,getSettings(db),now()));
        engine.cancelStaleJobs();
        return json(result);
      }
      if(path==='/api/ticket-setup')return json(await app.host.ticketStatus?.() ?? {state:'unknown'});
      if(path==='/api/ticket-setup/enable' || path==='/api/ticket-setup/restore'){
        if(body.confirmed!==true)return fail('invalid_confirmation',422);
        if(appState(db).paused)return fail('plugin_paused',409);
        if(!app.host.configureTicketHeader)throw Error('ticket_status_unknown');
        return json(await app.host.configureTicketHeader(path.endsWith('/enable')));
      }
      if(path==='/api/overview') {
        let online=true;
        try{await engine.reload();}
        catch(error){
          online=false;
          if(['gateway_http_401','gateway_http_403'].includes(error.message)){
            const key=await app.credentials.key('admin');
            const rejected=key?await app.host.verifyManagementKey(key).then(()=>false,error=>
              ['gateway_key_rejected','gateway_management_required'].includes(error.message)):true;
            if(rejected){app.sessions.revoke(session);return fail('pair_required',401);}
          }
        }
        const [concurrency,activity]=await Promise.all([
          online?app.host.accountConcurrency?.(engine.catalog):null,
          online?app.host.accountActivity?.(engine.catalog):null,
        ]);
        if(activity?.size)storeAccountSpeeds(db,activity);
        const estimates=online?app.host.quotaEstimates?.(engine.catalog,engine.statusByKey):null;
        const settings=getSettings(db);
        const activeManualModes=new Map(),activeHtml=new Map(),activeQuality=new Map();
        for(const {account_key,mode,state,source,request_id,options_json} of db.query(`SELECT account_key,mode,state,source,request_id,options_json
          FROM jobs WHERE state IN ('queued','running')`).iterate()){
          if(mode==='quality' && (state==='running' || !activeQuality.has(account_key)))activeQuality.set(account_key,state);
          if(source==='scheduled' && mode==='html'){
            if(state==='running' || !activeHtml.has(account_key))activeHtml.set(account_key,state);
          }
          if(source!=='manual' && request_id===null)continue;
          if(!activeManualModes.has(account_key))activeManualModes.set(account_key,[]);
          for(const item of JSON.parse(options_json).items)if(!activeManualModes.get(account_key).includes(item))activeManualModes.get(account_key).push(item);
        }
        const observedAt=now(),hoursOpen=inAccountHours(settings,observedAt);
        const catalogByKey=new Map();
        for(const entry of engine.catalog)if(!catalogByKey.has(entry.accountKey))catalogByKey.set(entry.accountKey,entry);
        const accounts=[];
        const warming=new Map(db.query('SELECT * FROM warmups WHERE enabled=1').all().map(row=>[row.account_key,row]));
        const groups=listGroups(db),byGroup=new Map(groups.map(group=>[group.id,group]));
        const scheduled=settings.enabled?qualityAccountKeys(db,settings):new Set();
        const single=settings.singleAccount?engine.single.overview(settings,observedAt):null;
        let nextQualityAt=null;
        for(const account of db.query(`SELECT a.account_key,a.label,a.kind,a.quality,a.observed_on,a.host_reserve,a.owner,a.manual,
          a.intent_rev,a.rest_until,a.schedule_suspended,a.schedule_override,a.import_ready_at,a.import_pending,
          sub.tier,sub.plan AS subscriptionPlan,sub.previous AS previousPlan,sub.pending,m.group_id,coalesce(cycle.rest_started_at,c.failed_at) AS rest_since,r.next_quality,r.next_html,cycle.failures,cycle.phase,cycle.blocker,s.model AS speed_model,s.measured_at AS speed_at,s.tps,
          o.failures AS observation_failures,o.next_at AS observation_next,cap.cap,cap.source AS cap_source,cap.reason AS cap_reason,
          (SELECT json_group_array(reason ORDER BY reason) FROM holds WHERE account_key=a.account_key) AS held,
          action.status AS route_status,action.reason_code,h.before_quality,h.evidence_json,
          pic.picture_id,pic.captured_at,pic.preview_html IS NOT NULL AS native,pic.animation IS NOT NULL AS animated,
          monitor.score AS monitor_score,monitor.sample_at AS monitor_at,
          (SELECT j.finished_at FROM jobs j WHERE j.account_key=a.account_key AND j.state='done'
            AND EXISTS(SELECT 1 FROM attempts WHERE job_id=j.job_id) ORDER BY j.finished_at DESC LIMIT 1) AS last_test_at
          FROM accounts a LEFT JOIN group_members m USING(account_key)
          LEFT JOIN monitor_groups g ON g.id=m.group_id LEFT JOIN subscriptions sub USING(account_key)
          LEFT JOIN probe_monitor monitor ON monitor.account_key=a.account_key AND monitor.model=${profileModel}
          LEFT JOIN rules r ON r.account_key=a.account_key AND r.selected=1
          LEFT JOIN quality_cycles cycle ON cycle.account_key=a.account_key
          LEFT JOIN account_speeds s ON s.account_key=a.account_key
          LEFT JOIN recovery_checks c USING(account_key)
          LEFT JOIN quality_observations o USING(account_key)
          LEFT JOIN stability_caps cap USING(account_key)
          LEFT JOIN route_actions action ON action.rowid=CASE WHEN a.observed_on=0 THEN
            (SELECT rowid FROM route_actions WHERE account_key=a.account_key AND desired_on=1 AND intent_rev=a.intent_rev ORDER BY created_at DESC,rowid DESC LIMIT 1) END
          LEFT JOIN history h ON h.rowid=(SELECT rowid FROM history WHERE account_key=a.account_key AND mode<>'html' AND deleted_by IS NULL ORDER BY finished_at DESC,run_id DESC LIMIT 1)
          LEFT JOIN pictures pic ON pic.rowid=(SELECT rowid FROM pictures WHERE account_key=a.account_key AND deleted_by IS NULL ORDER BY captured_at DESC,picture_id DESC LIMIT 1)
          WHERE a.present=1 ORDER BY a.label,a.account_key`).iterate(JSON.stringify(settings.planProfiles),settings.model)){
          const key=account.account_key;
          const raw=catalogByKey.get(key);
          const plan=resolvePlan(settings,byGroup.get(account.group_id),account);
          const {model,effort,profileSource,previousPlan,planPending,probe,candy,fingerprint}=plan;
          const detection={model,effort,profileSource,previousPlan,planPending,probe,candy,fingerprint,issue:raw?modelIssue(plan,raw):null};
          const status=engine.statusByKey.get(key);
          const observation=account.observation_failures===null?null:{failures:account.observation_failures,next_at:account.observation_next};
          const followUp=observation || account.import_pending || ['retry','degraded'].includes(account.phase);
          const holds=JSON.parse(account.held);
          const blocker=account.blocker || (!followUp && holds.includes('limit')?'limit':null);
          const singleRow=single?.accounts.get(key);
          const shortOnly=settings.monitorEnabled && account.observed_on && account.phase==='healthy' && !followUp;
          const due=shortOnly?null:single?(scheduled.has(key)&&(!account.host_reserve || account.import_pending)?singleRow?.nextAt??null:null):
            scheduled.has(key) && !account.host_reserve && (!blocker || observation)?observation?.next_at??account.next_quality:null;
          if((!single || singleRow?.state==='current') && due!==null && (nextQualityAt===null || due<nextQualityAt))nextQualityAt=due;
          const routing=account.route_status===null?null:{status:account.route_status,reason:account.reason_code};
          accounts.push({accountKey:key,label:account.label,user:raw?.user??'',groupId:account.group_id,kind:account.kind,quality:account.quality,observedOn:account.observed_on===null ? null : !!account.observed_on,
            hostReserve:!!account.host_reserve,owner:account.owner,manual:account.manual,intentRev:account.intent_rev,holds,routing,models:raw?.models ?? [],detection,plan:plan.subscriptionPlan || raw?.plan || status?.subscription?.plan || null,
            paidUntil:tierKey(plan.subscriptionPlan)===tierKey(status?.subscription?.plan)?status?.subscription?.paidUntil??null:null,restSince:account.rest_since,restUntil:settings.restEnabled?account.rest_until:null,
            quotaEstimates:estimates?.get(key)??[],
            monitorScore:account.monitor_at>observedAt?engine.monitor.detail(key).summary.score:account.monitor_score,
            lastTestAt:account.last_test_at,nextHtmlAt:settings.htmlAuto?account.next_html:null,
            nextQualityAt:due,qualityFailures:account.failures??0,qualityPhase:account.phase,
            observation,usageCap:{percent:account.cap??100,source:account.cap_source??'default',reason:account.cap_reason},
            qualityBlocker:blocker,qualityRunState:activeQuality.get(key)??null,
            scheduleSuspended:!!account.schedule_suspended,outsideAccountHours:!hoursOpen && !account.schedule_override,
            importReadyAt:account.import_ready_at>observedAt?account.import_ready_at:null,
            importPending:!!account.import_pending,
            singleState:singleRow?.state??null,singlePosition:singleRow?.position??null,
            htmlAutoState:settings.htmlAuto?activeHtml.get(key)??null:null,activeManualModes:activeManualModes.get(key)??[],
            warmup:warming.has(key),warmupResult:warming.get(key)?.result??null,
            concurrency:concurrency?.get(key)??null,activity:activity?.get(key)?.display??null,
            lastSpeed:account.speed_at===null?null:{model:account.speed_model,at:account.speed_at,tps:account.tps},
            latestEvidence:account.evidence_json===null?[]:JSON.parse(account.evidence_json),beforeQuality:account.before_quality,
            quota:status?.quota ?? null,resetCredits:status?.resetCredits??null,login:status?.login ?? 'unknown',
            latestPictureId:account.picture_id,latestPictureAt:account.captured_at,
            latestPictureNative:!!account.native,latestPictureAnimated:!!account.animated});
        }
        const lastScheduled=db.query("SELECT category,finished_at FROM history WHERE source='scheduled' AND mode<>'html' AND deleted_by IS NULL ORDER BY finished_at DESC LIMIT 1").get();
        return json({accounts,online,nextQualityAt,lastScheduled,settings,singleCurrentKey:single?.currentKey??null,singleQueue:single?.queue??[],singleCurrents:single?.currents??{},singleQueues:single?.queues??{},configRev:appState(db).config_rev,capabilities:{...app.host.capabilities,html:!!engine.render,accountConcurrencyMax:app.host.setAccountConcurrency?maxAccountConcurrency:null},
          groups,selectedKeys:db.query('SELECT account_key FROM rules WHERE selected=1').all().map(row=>row.account_key)});
      }
      if(path==='/api/settings') {
        const before=appState(db).policy_rev;
        const previous=getSettings(db);
        const saved=command(()=>{const result=saveSettings(db,body.expectedRev,body.patch,now());if(result.settings.enabled)prunePictures(db,now());return result;});
        const current=getSettings(db);
        if(before!==appState(db).policy_rev || previous.enabled!==current.enabled)engine.configurationChanged();
        else if(previous.ungroupedEnabled!==current.ungroupedEnabled || previous.htmlAuto!==current.htmlAuto || previous.htmlPrompt!==current.htmlPrompt)engine.cancelStaleJobs();
        if(Object.hasOwn(body.patch,'detectionConcurrency') || Object.hasOwn(body.patch,'htmlConcurrency'))engine.fillSlots();
        return json(saved);
      }
      if(path==='/api/runs') {
        const reply=engine.submit(body);
        engine.fillSlots();
        return json(reply,202);
      }
      if(path==='/api/run-progress')return json(readProgress(db,numeric(params,'after',null),params.get('requestId'),engine.jobControllers));
      if(segments[2]==='jobs' || segments[2]==='actions') {
        const job=segments[2]==='jobs';
        const row=job ? db.query('SELECT job_id AS id,state,finished_at FROM jobs WHERE job_id=?').get(segments[3])
          : db.query('SELECT action_id AS actionId,account_key AS accountKey,status,desired_on AS desiredOn,readback_on AS observedOn,reason_code AS reasonCode,intent_rev AS intentRev FROM route_actions WHERE action_id=?').get(segments[3]);
        return row ? json(row) : fail('not_found',404);
      }
      if(segments[2]==='accounts' && segments[4]==='quota') {
        const signal=engine.controller.signal;
        const account=await app.host.readRouting(segments[3]);
        if(signal.aborted)return fail('plugin_paused',409);
        const snapshot=app.host.refreshQuotaForDisplay ? await app.host.refreshQuotaForDisplay(account) : {quota:await app.host.refreshAccountQuota(account)};
        if(signal.aborted)return fail('plugin_paused',409);
        const subscription=engine.updateAccountStatus(account.accountKey,snapshot,true);
        if(account.plan && tierKey(account.plan)!==tierKey(accountPlan(db,account.accountKey,getSettings(db)).subscriptionPlan))await engine.reload();
        const current=accountPlan(db,account.accountKey,getSettings(db)).subscriptionPlan || subscription?.plan || account.plan || null;
        const status=engine.statusByKey.get(account.accountKey);
        return json({quota:status.quota??null,resetCredits:status.resetCredits??null,resetRead:!!status.resetCredits && status.resetCredits===snapshot.quota?.report?.resets,
          login:status.login??'unknown',plan:current,paidUntil:tierKey(current)===tierKey(subscription?.plan)?subscription?.paidUntil??null:null});
      }
      if(segments[2]==='accounts' && segments[4]==='reset') {
        if(!app.host.useReset)throw Error('quota_reset_unavailable');
        if(body.confirmed!==true)return fail('invalid_confirmation',422);
        const key=segments[3];
        if(resetting.has(key))return fail('quota_reset_conflict',409);
        let reservation;
        try {reservation=onceWithState(db,body.requestId,{path,body},now(),()=>({code:'quota_reset_pending'}));}
        catch(error) {return fail(error.message,errorStatus(error.message));}
        const prior=reservation.reply;
        if(!reservation.created){
          if(prior.code==='reset')return json({code:'reset',refreshed:prior.refreshed===true});
          const code=prior.code==='quota_reset_pending'?'quota_reset_conflict':prior.code??'quota_reset_uncertain';
          return fail(code,errorStatus(code));
        }
        resetting.add(key);
        const save=result=>db.query('UPDATE commands SET reply_json=? WHERE request_id=?').run(JSON.stringify(result),body.requestId);
        try {
          const account=await app.host.readRouting(key);
          if(engine.controller.signal.aborted)throw Error('plugin_paused');
          await app.host.useReset(account);
          const previous=engine.statusByKey.get(key);
          const resetAt=now();
          db.query('INSERT INTO reset_boundaries VALUES(?,?) ON CONFLICT(account_key) DO UPDATE SET used_at=max(used_at,excluded.used_at)').run(key,resetAt);
          engine.statusByKey.set(key,{...previous,resetCredits:null,quota:null,quotaReadAt:resetAt});
          try{resetTrials(db,key,resetAt);}catch{app.host.trialError=true;}
          const result={code:'reset',refreshed:false};
          save(result);
          try{
            const snapshot=await app.host.refreshQuotaForDisplay(account);
            if(snapshot)engine.updateAccountStatus(key,snapshot);
            const report=snapshot?.quota?.report;
            if(report?.readAt>resetAt && report.resets && engine.statusByKey.get(key)?.resetCredits===report.resets){
              result.refreshed=true;
              save(result);
            }
          }catch{}
          return json(result);
        } catch(error) {
          const code=['no_credit','nothing_to_reset','quota_reset_unauthorized','quota_reference_unavailable','account_unavailable','plugin_paused'].includes(error.message)
            ? error.message:'quota_reset_uncertain';
          save({code});return fail(code,errorStatus(code));
        } finally {resetting.delete(key);}
      }
      if(segments[2]==='accounts' && segments[4]==='warmup')return json(command(()=>{
        const key=segments[3];
        if(typeof body.enabled!=='boolean')throw Error('invalid_warmup');
        if(!db.query("SELECT 1 FROM accounts WHERE account_key=? AND present=1 AND provider='codex' AND kind='oauth'").get(key))throw Error('account_unavailable');
        db.query(`INSERT INTO warmups(account_key,enabled) VALUES(?,?) ON CONFLICT(account_key)
          DO UPDATE SET enabled=excluded.enabled,checked_at=NULL,result=NULL`).run(key,+body.enabled);
        return {enabled:body.enabled};
      }));
      if(segments[2]==='accounts' && segments[4]==='usage-cap')return json(command(()=>setCap(db,segments[3],body.cap,now())));
      if(segments[2]==='accounts' && segments[4]==='concurrency') {
        if(!app.host.setAccountConcurrency)throw Error('account_concurrency_unavailable');
        const {limit}=body;
        if(limit!==null && (!Number.isSafeInteger(limit) || limit<0 || limit>maxAccountConcurrency))return fail('invalid_account_concurrency',422);
        const reading=await app.host.setAccountConcurrency(segments[3],limit,engine.controller.signal);
        engine.single.reading=null;
        return json(reading);
      }
      if(segments[2]==='accounts') return json(userAction(db,segments[3],body.enabled,body.expectedIntentRev,body.requestId,now()),202);
      if(path==='/api/history') {
        const search=(params.get('search')??'').trim().toLowerCase();
        const aliasKeys=search ? engine.catalog.filter(row=>[row.user,row.label].some(value=>value?.toLowerCase().includes(search))).map(row=>row.accountKey) : [];
        return json(listHistory(db,{key:params.get('accountKey'),source:params.get('source'),search,aliasKeys,types:params.has('categories') ? params.get('categories').split(',').filter(Boolean):undefined,
          includeHtml:params.get('includeHtml')==='true',pending:params.get('pending')==='true',from:numeric(params,'fromMs',null),to:numeric(params,'toMs',null),page:numeric(params,'page',1),size:numeric(params,'pageSize',10),now:now()}));
      }
      if(path==='/api/pictures') {
        if(!params.get('accountKey')) return fail('invalid_account',422);
        const items=listPictures(db,params.get('accountKey'));return json({items,total:items.length});
      }
      if(segments[2]==='pictures') {
        if(params.get('preview')==='html'){
          const picture=db.query('SELECT preview_html FROM pictures WHERE picture_id=? AND deleted_by IS NULL').get(segments[3]);
          if(!picture?.preview_html)return fail('not_found',404);
          return json({html:picture.preview_html});
        }
        const picture=params.get('animation')==='1'
          ? db.query('SELECT animation AS media FROM pictures WHERE picture_id=? AND deleted_by IS NULL').get(segments[3])
          : db.query('SELECT webp AS media FROM pictures WHERE picture_id=? AND deleted_by IS NULL').get(segments[3]);
        if(!picture?.media) return fail('not_found',404);
        headers.set('Content-Type','image/webp');return new Response(picture.media,{headers});
      }
      if(segments[2]==='selection-uploads') {
        for(const [key,upload] of uploads) if(upload.expires<=now()) uploads.delete(key);
        const key=`${session}/${segments[3]}`,part=Number(segments[4]);
        if(part>199 || !Array.isArray(body.ids) || body.ids.length>500 || body.ids.some(id=>typeof id!=='string'||id.length>128)) return fail('invalid_ids',422);
        const upload=uploads.get(key) ?? {parts:new Map(),kind:body.kind,accountKey:body.accountKey ?? null,expires:now()+300000};
        if(upload.kind!==body.kind || upload.accountKey!==(body.accountKey??null)) return fail('selection_conflict',409);
        const old=upload.parts.get(part);
        if(old && JSON.stringify(old)!==JSON.stringify(body.ids)) return fail('selection_conflict',409);
        upload.parts.set(part,body.ids);uploads.set(key,upload);return json({part});
      }
      if(path==='/api/deletions') return json(command(()=>{
        let ids=body.ids;
        if(body.uploadId){const upload=uploads.get(`${session}/${body.uploadId}`);
          if(!upload || upload.expires<=now() || upload.kind!==body.kind || upload.accountKey!==(body.accountKey??null) || upload.parts.size!==body.partCount) throw Error('selection_conflict');
          ids=[];for(let index=0;index<body.partCount;index++){const part=upload.parts.get(index);if(!part) throw Error('selection_conflict');ids.push(...part);}}
        return hideBatch(db,body.kind,ids,body.accountKey??null,now());
      }));
      if(segments[2]==='deletions') return json(command(()=>undoBatch(db,segments[3],now())));
      if(path==='/api/clear' && body.confirmed===true && ['history','image'].includes(body.kind)) return json(command(()=>clearKind(db,body.kind)));
      return fail('invalid_command',422);
    } catch(error) {
      const code=/^[a-z_]+(?::[a-zA-Z_]+)?$/.test(error.message) ? error.message : 'service_unavailable';
      return fail(code,errorStatus(code));
    }
  };
}
