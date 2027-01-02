import { appState, getAccount, getRule, getSettings, syncAccounts,restoreImportDue,clearImportCooldown } from '../db/catalog.mjs';
import { withWrite } from '../db/open.mjs';
import { appendHistory, savePicture, expireDeletions, prunePictures } from '../db/records.mjs';
import { enqueue, claim, reserveAttempt, isCurrent, once, mergeManualJob } from './queue.mjs';
import { dispatchAction, holdsFor, queueAction, queueImportStops, queueReserveStops, quotaHeldSince, reconcileSwitches, resolveUncertain } from './actions.mjs';
import { runChecks } from './detect.mjs';
import { reconcileDue } from './reconcile.mjs';
import { applyOAuthRound } from '../domain/oauth401.mjs';
import { consumeEvent,promoteRestingEvents } from './events.mjs';
import { suggestedModel,tierKey } from '../domain/settings.mjs';
import { SingleAccount } from './single-account.mjs';
import {warmNext} from './warmup.mjs';
import {ProbeMonitor} from './monitor.mjs';
import {recordRecovery} from './quality-recovery.mjs';
import { accountPlan,accountScope,qualityAccountKeys,rememberSubscription } from '../db/groups.mjs';
import { compatibleQuota,requiredWindows,quotaIsCurrent } from '../host/eligibility.mjs';
import { capReached,withinCap } from '../db/stability.mjs';
import { detectionAllowed,inAccountHours } from '../domain/account-schedule.mjs';
import { applyAccountHours } from './account-hours.mjs';
import {observeCycle,recalculateCycles,updateCycle} from '../db/quality-cycle.mjs';

const hoursClosed=new DOMException('outside_account_hours','AbortError');

export class Engine {
  constructor(db,host,{now=Date.now,render=null,syncProviderPool=null}={}) {
    this.db=db; this.host=host; this.now=now; this.render=render;
    this.controller=new AbortController();
    this.admission=new AbortController();
    this.work=new AbortController();
    this.single=new SingleAccount(this);
    this.monitor=new ProbeMonitor(this);
    this.epoch=withWrite(db,()=>{
      db.exec(`UPDATE app_state SET worker_epoch=worker_epoch+1,paused=0;
        UPDATE accounts SET owner='uncertain' WHERE account_key IN (SELECT account_key FROM route_actions WHERE status='sent');
        UPDATE route_actions SET status='uncertain',dispatch_reason=coalesce(dispatch_reason,reason_code),reason_code='restart_before_ack' WHERE status='sent';
        UPDATE route_actions SET status='queued' WHERE status='prepared';
        UPDATE rules SET count401=0,revoked_epoch=NULL WHERE rule_id IN (SELECT rule_id FROM jobs WHERE state='running');
        UPDATE jobs SET state='interrupted',lease_until=NULL WHERE state='running';`);
      db.exec(`UPDATE accounts SET manual='manual_off',owner='external'
        WHERE observed_on=0 AND manual='auto' AND owner='plugin' AND 'user'=(
          SELECT CASE WHEN r.desired_on=0 AND r.readback_on=0 THEN r.origin END FROM route_actions r
          WHERE r.account_key=accounts.account_key AND r.intent_rev=accounts.intent_rev AND r.status='confirmed'
          ORDER BY r.rowid DESC LIMIT 1)`);
      const settings=getSettings(db),started=this.now();
      db.query("UPDATE jobs SET state='cancelled',finished_at=? WHERE source='scheduled' AND state='queued'").run(started);
      db.query(`INSERT OR IGNORE INTO resting_events
        SELECT account_key,coalesce(json_extract(options_json,'$.channel'),'direct'),rule_rev,policy_rev FROM jobs
        WHERE source='event' AND state='queued' AND mode='quality' AND due_at>?`).run(started);
      db.query("UPDATE jobs SET state='cancelled',finished_at=? WHERE source='event' AND state='queued' AND mode='quality' AND due_at>?").run(started,started);
      const qualityKeys=settings.enabled?[...qualityAccountKeys(db,settings)]:[];
      db.query(`UPDATE rules SET next_quality=CASE WHEN account_key IN (SELECT value FROM json_each(?)) THEN ? ELSE NULL END,
        next_html=CASE WHEN coalesce((SELECT g.enabled FROM group_members m JOIN monitor_groups g ON g.id=m.group_id WHERE m.account_key=rules.account_key),?) THEN ? ELSE NULL END
        WHERE selected=1`).run(JSON.stringify(qualityKeys),started+settings.qualityMinutes*60000,+settings.ungroupedEnabled,settings.htmlAuto?started+settings.htmlMinutes*60000:null);
      if(settings.importCooldownMinutes===0)clearImportCooldown(db,started);
      restoreImportDue(db);
      if(!settings.singleAccount)db.query('UPDATE quality_observations SET next_at=? WHERE next_at<=?').run(started+settings.observationMinutes*60000,started);
      recalculateCycles(db,settings,started,{restart:true});
      db.query('UPDATE accounts SET schedule_override=0,override_until=NULL WHERE schedule_override=1 AND (override_until IS NULL OR override_until<=?)').run(started);
      if(!settings.enabled)db.exec('UPDATE app_state SET paused=1');
      return appState(db).worker_epoch;
    });
    this.running=new Set();
    this.activeAccounts=new Map();
    this.jobControllers=new Map();
    this.lastMaintenance=-Infinity;
    this.lastError=null;
    this.catalog=[];
    this.routingWrites=new Set();
    this.catalogRead=null;
    this.statusByKey=new Map();
    this.planConflicts=new Set();
    this.quotaRead=-Infinity;
    this.poolRead=-Infinity;
    this.syncProviderPool=syncProviderPool;
    this.probeDisabled=!!db.query("SELECT 1 FROM attempts WHERE item='probe' AND result='budget_violation' LIMIT 1").get();
  }

  statusForQuota(key,quota){
    const previous=this.statusByKey.get(key);
    const now=this.now(),readAt=quota?.report?.readAt;
    if(previous?.quotaReadAt>now && Number.isFinite(readAt) && readAt<=now && now-readAt<=60000){
      const {quotaReadAt,quota:oldQuota,resetCredits,subscription,...status}=previous;
      if(subscription?.readAt<=now)status.subscription=subscription;
      return status;
    }
    return previous;
  }

  updateAccountStatus(key,snapshot,refreshed=false){
    const previous=this.statusForQuota(key,snapshot.quota);
    const report=snapshot.quota?.report;
    const previousRead=previous?.quotaReadAt;
    const boundary=this.db.query('SELECT used_at FROM reset_boundaries WHERE account_key=?').get(key);
    const conflict=!compatibleQuota(previous?.quota?.report,report) || report && report.readAt===previousRead &&
      report.resets && previous?.resetCredits && report.resets.count!==previous.resetCredits.count;
    const outdated=conflict || boundary && !(report?.readAt>boundary.used_at) || (Number.isFinite(report?.readAt) ? report.readAt>this.now() || report.readAt<previousRead
      : Number.isFinite(previousRead) && !!report?.resets);
    let subscription=previous?.subscription;
    if(!outdated && report?.plan && Number.isFinite(report.readAt) && (!subscription || report.readAt>=subscription.readAt)){
      subscription={plan:report.plan,readAt:report.readAt,paidUntil:report.plan.trim().toLowerCase()==='free'?null:report.paidUntil??null};
    }
    if(!outdated && report?.plan && Number.isFinite(report.readAt)){
      const catalog=this.db.query('SELECT g.plan,s.tier FROM gateway_refs g LEFT JOIN subscriptions s USING(account_key) WHERE g.account_key=?').get(key);
      if(catalog){
        const stale=!catalog.plan && catalog.tier && (this.now()-report.readAt>60000 || previous?.subscription?.readAt===report.readAt);
        const mismatch=catalog.plan && tierKey(catalog.plan)!==tierKey(report.plan);
        const fresh=refreshed && this.now()-report.readAt<=60000 && tierKey(catalog.plan)!=='free';
        if(!mismatch || refreshed)this.planConflicts.delete(key);
        else if(report.readAt!==previous?.subscription?.readAt && this.host.refreshAccountQuota)this.planConflicts.add(key);
        if(mismatch && !fresh)rememberSubscription(this.db,key,null,true,this.now());
        else if(!stale)rememberSubscription(this.db,key,fresh?report.plan:catalog.plan || report.plan,!!mismatch,this.now());
      }
    }
    const resetCredits=snapshot.login==='required'?null:report?.resets && !outdated?report.resets:previous?.resetCredits;
    this.statusByKey.set(key,{...previous,...snapshot,subscription,resetCredits,
      quota:outdated?previous?.quota:(snapshot.quota??previous?.quota),
      quotaReadAt:outdated?previousRead:(report?.readAt??previousRead)});
    return subscription;
  }

  async reload() {
    const stopped=()=>this.controller.signal.aborted;
    if(stopped())throw Error('plugin_paused');
    if (this.loading) return this.loading;
    const protectedRouting=new Set(this.routingWrites);
    this.catalogRead=protectedRouting;
    const loading=this.host.listAccounts().then(async listed=>{
      if (stopped()) throw Error('job_cancelled');
      const changed=new Map();
      const rows=syncAccounts(this.db,listed,this.host.instance ?? 'lab',protectedRouting,this.now(),this.host.refreshAccountQuota?changed:null);
      await resolveUncertain(this,listed,protectedRouting);
      if(stopped())throw Error('job_cancelled');
      this.syncProviderPool?.(this.db,rows,this.now());
      this.catalog=rows;
      if(this.host.quotaSnapshot && (this.quotaRead>this.now() || this.now()-this.quotaRead>=15000)) {
        this.quotaRead=this.now();
        const snapshot=await this.host.quotaSnapshot(rows).catch(()=>new Map());
        if(stopped())throw Error('job_cancelled');
        for(const [key,value] of snapshot)this.updateAccountStatus(key,value);
        if(snapshot.size && getSettings(this.db).enabled){
          try{this.host.sampleQuota?.(rows,this.statusByKey);}catch{this.host.trialError=true;}
        }
      }
      if(this.planConflicts.size){
        for(const row of rows)if(this.planConflicts.has(row.accountKey))changed.set(row.accountKey,row);
        this.planConflicts.clear();
      }
      if(changed.size){
        for(const [key,row] of changed){
          if(stopped())throw Error('job_cancelled');
          const quota=await this.host.refreshAccountQuota(row,quotaHeldSince(this.db,key)).catch(()=>null);
          if(stopped())throw Error('job_cancelled');
          if(quota?.report?.plan)this.updateAccountStatus(key,{quota},true);
          else rememberSubscription(this.db,key,null,true,this.now());
        }
        const verified=await this.host.listAccounts().catch(()=>null);
        if(stopped())throw Error('job_cancelled');
        if(verified){
          this.catalog=syncAccounts(this.db,verified,this.host.instance??'lab',protectedRouting,this.now());
          this.syncProviderPool?.(this.db,this.catalog,this.now());
          for(const row of this.catalog){
            if(!changed.has(row.accountKey) || !row.plan)continue;
            const report=this.statusByKey.get(row.accountKey)?.subscription;
            if(report && tierKey(report.plan)!==tierKey(row.plan))rememberSubscription(this.db,row.accountKey,null,true,this.now());
          }
          return this.catalog;
        }
      }
      return rows;
    }).finally(()=>{
      if(this.catalogRead===protectedRouting)this.catalogRead=null;
      if(this.loading===loading)this.loading=null;
    });
    this.loading=loading;
    return loading;
  }

  submit({source,mode,accountKey,accountKeys,requestId,groupRun}) {
    if(this.controller.signal.aborted)throw Error('plugin_paused');
    if(!['manual','batch'].includes(source) || (source==='manual' ? !['html','candy','probe','fingerprint','quality'].includes(mode) : !['html','quality'].includes(mode))) throw Error('invalid_mode');
    if(groupRun!==undefined && (groupRun!==true || source!=='batch' || mode!=='quality' || !Array.isArray(accountKeys)))throw Error('invalid_group_run');
    return once(this.db,requestId,{source,mode,accountKey,accountKeys,groupRun},this.now(),()=>{
      let keys=[accountKey];
      if(source==='batch'){
        const available='SELECT account_key FROM rules JOIN accounts USING(account_key) WHERE selected=1 AND present=1';
        if(accountKeys===undefined)keys=this.db.query(available).all().map(row=>row.account_key);
        else{
          if(!Array.isArray(accountKeys))throw Error('invalid_selection');
          keys=[...new Set(accountKeys)];
          const selected=this.db.query(available+' AND account_key=?');
          if(keys.some(key=>typeof key!=='string' || !selected.get(key)))throw Error('invalid_selection');
        }
      }
      if(!keys.length) throw Error('invalid_selection');
      const settings=getSettings(this.db);
      const now=this.now(),open=inAccountHours(settings,now);
      if(!open && keys.some(key=>{
        const account=getAccount(this.db,key);
        return !account?.schedule_override || !(account.override_until>now);
      }))throw Error('outside_account_hours');
      if(!settings.model && this.catalog.length){
        const selected=new Set(this.db.query('SELECT account_key FROM rules WHERE selected=1').all().map(row=>row.account_key));
        const targets=selected.size ? this.catalog.filter(account=>selected.has(account.accountKey)) : this.catalog;
        const suggestion=suggestedModel(targets);
        if(suggestion.model){
          Object.assign(settings,suggestion);
          this.db.query('UPDATE app_state SET settings_json=?,config_rev=config_rev+1,routing_rev=routing_rev+1,policy_rev=policy_rev+1 WHERE singleton=1').run(JSON.stringify(settings));
        }
      }
      if(settings.singleAccount && source==='batch' && mode==='quality'){
        const order=new Map(this.single.rows(settings).map((row,index)=>[row.key,index]));
        keys.sort((left,right)=>(order.get(left)??Infinity)-(order.get(right)??Infinity));
      }
      const jobIds=[],batchScopes=new Map();
      for(const key of keys){
        const plan=accountPlan(this.db,key,settings);
        if(mode==='quality' && !plan.probe && !plan.candy && !plan.fingerprint)continue;
        const ordered=settings.singleAccount && source==='batch' && mode==='quality';
        const scope=ordered?accountScope(this.db,key):null;
        const shared=mergeManualJob(this.db,key,mode,requestId,now,source,plan,batchScopes.get(scope));
        if(mode!=='html' || shared)this.db.query(`UPDATE jobs SET state='cancelled',finished_at=? WHERE account_key=?
          AND state='queued' AND mode=? AND source='scheduled' AND job_id IS NOT ?`).run(now,key,mode==='html'?'html':'quality',shared);
        jobIds.push(shared??enqueue(this.db,{key,source,mode,requestId,dedupe:`command:${requestId}:${key}`},now,plan));
        if(ordered)batchScopes.set(scope,jobIds.at(-1));
      }
      if(!jobIds.length)throw Error('invalid_methods');
      return source==='manual' && mode!=='quality'?{requestId,jobIds,requestedItem:mode}:{requestId,jobIds};
    });
  }

  schedule(now) {
    const settings=getSettings(this.db),open=inAccountHours(settings,now);
    withWrite(this.db,()=>{
      const deadline=now+settings.observationMinutes*60000;
      this.db.query('UPDATE quality_observations SET next_at=? WHERE next_at>?').run(deadline,deadline);
      for(const [column,mode,minutes] of [['next_quality','quality',settings.qualityMinutes],['next_html','html',settings.htmlMinutes]]) {
        if(mode==='quality' && (!settings.enabled || settings.singleAccount))continue;
        const dueColumn=mode==='quality'?'coalesce(observation.next_at,rules.next_quality)':'rules.next_html';
        const rows=this.db.query(`SELECT rules.*,accounts.rest_until,accounts.import_ready_at,accounts.import_pending,accounts.observed_on,accounts.schedule_override,cycle.phase,cycle.blocker,observation.next_at AS observation_due,${dueColumn} AS due
          FROM rules JOIN accounts USING(account_key) LEFT JOIN quality_cycles cycle USING(account_key)
          LEFT JOIN quality_observations observation USING(account_key) WHERE selected=1 AND present=1 AND ${dueColumn}<=?
          AND (? OR accounts.schedule_override=1)
          AND (? OR observation.next_at IS NOT NULL OR NOT EXISTS(SELECT 1 FROM holds h WHERE h.account_key=accounts.account_key AND h.reason='limit'))
          AND accounts.host_reserve=0`).all(now,+open,+(mode==='html'));
        for(const rule of rows) {
          if(settings.singleAccount && (mode==='html' && rule.observed_on!==1 || !this.single.isCurrent(rule.account_key)))continue;
          const due=rule.due;
          const observing=mode==='quality' && rule.observation_due!==null;
          if(!detectionAllowed(rule,settings,now))continue;
          if(mode==='quality' && settings.monitorEnabled && rule.phase==='healthy' && rule.observed_on && !rule.import_pending && !observing)continue;
          if(mode==='quality' && rule.blocker && !observing)continue;
          if(observing){
            const status=this.statusByKey.get(rule.account_key);
            if(status?.login==='required' || status?.cooldown==='active' || status?.quota && requiredWindows(status.quota).some(window=>window.state==='full'))continue;
          }
          const plan=accountPlan(this.db,rule.account_key,settings);
          const enabled=plan.autoEnabled && (mode==='html' ? plan.htmlAuto : plan.probe||plan.candy||plan.fingerprint);
          const resting=mode==='quality' && !observing && settings.restEnabled && rule.rest_until>now;
          const pending=this.db.query(`SELECT 1 FROM jobs WHERE account_key=? AND mode=? AND (state='queued' OR state='running') LIMIT 1`).get(rule.account_key,mode);
          if(enabled && !resting && !pending) enqueue(this.db,{key:rule.account_key,source:'scheduled',mode,dedupe:`scheduled:${rule.rule_id}:${rule.rule_rev}:${mode}:${due}:${this.epoch}`},now);
          if(observing){
            if(enabled && !pending)this.db.query('UPDATE quality_observations SET next_at=? WHERE account_key=?').run(now+plan.observationMinutes*60000,rule.account_key);
          }else this.db.query(`UPDATE rules SET ${column}=? WHERE rule_id=?`).run(enabled ? resting ? rule.rest_until : now+minutes*60000:null,rule.rule_id);
        }
      }
    });
  }

  async run(job,signal) {
    try{return await this.execute(job,signal);}
    catch(error){
      if(error.message!=='subscription_changed')throw error;
      const db=this.db;
      withWrite(db,()=>{
        if(signal.aborted || !isCurrent(db,job,this.now()))throw Error('job_cancelled');
        if(!db.query('SELECT 1 FROM attempts WHERE job_id=?').get(job.job_id))return;
        const archived=crypto.randomUUID();
        db.query(`INSERT INTO jobs(job_id,account_key,rule_id,dedupe_key,source,mode,state,config_rev,policy_rev,rule_rev,intent_rev,history_epoch,image_epoch,options_json,due_at,finished_at)
          SELECT ?,account_key,rule_id,?,source,mode,'cancelled',config_rev,policy_rev,rule_rev,intent_rev,history_epoch,image_epoch,options_json,due_at,?
          FROM jobs WHERE job_id=?`).run(archived,'subscription:'+archived,this.now(),job.job_id);
        db.query('UPDATE attempts SET job_id=? WHERE job_id=?').run(archived,job.job_id);
      });
      job.samples=0;
      return this.run(job,signal);
    }
  }

  async execute(job,signal) {
    const db=this.db;
    const stillCurrent=()=>!signal.aborted && isCurrent(db,job,this.now());

    const account=(await this.reload()).find(row=>row.accountKey===job.account_key);
    if(!account || !stillCurrent()) throw Error('job_cancelled');
    const key=job.account_key;
    const settings=accountPlan(db,key,getSettings(db));
    const stored=db.query('SELECT options_json FROM jobs WHERE job_id=?').get(job.job_id).options_json;
    const options=JSON.parse(stored);
    if(options.requestedMode==='quality')options.items=['probe','candy','fingerprint'].filter(item=>settings[item]);
    else if(options.requestedMode)options.items=[options.requestedMode];
    if(!options.items.length || options.channel==='bps' && !settings.candy)throw Error('job_cancelled');
    Object.assign(options,{model:settings.model,effort:settings.effort,plan:settings.subscriptionPlan});
    const serialized=JSON.stringify(options);
    if(serialized!==stored)db.query('UPDATE jobs SET options_json=? WHERE job_id=?').run(serialized,job.job_id);
    const checkPlan=()=>{
      const revision=db.query('SELECT revision FROM subscriptions WHERE account_key=?').get(key)?.revision??null;
      if(revision!==settings.planRevision)throw Error('subscription_changed');
    };
    const verifyPlan=async()=>{
      if(settings.subscriptionPlan && !signal.aborted && !this.controller.signal.aborted)await this.reload();
      checkPlan();
    };
    const original=getAccount(db,job.account_key);
    const started=this.now();
    const priorObservation=db.query('SELECT 1 FROM quality_observations WHERE account_key=?').get(job.account_key);
    let hadTraffic=[...this.single.leases].some(lease=>lease.key===job.account_key);
    const work=this.work.signal;
    const canRecordFailure=()=>!work.aborted && (!signal.aborted || signal.reason===hoursClosed) && isCurrent(db,job,this.now(),true);
    const earlyRecovery=settings.singleAccount && job.source==='scheduled' && job.mode==='quality';
    const supportsCredentialEvidence=job.mode==='quality' && options.channel!=='bps' && account.kind==='oauth'
      && this.host.capabilities.credentialEvidence && typeof this.host.readCredentialEvidence==='function';
    const initialCredential=supportsCredentialEvidence ? await this.host.readCredentialEvidence(account).catch(()=>null):null;
    const result=await runChecks({db,host:this.host,account,settings,items:options.items,before:original.quality,channel:options.channel,
      context:{manual:job.source==='manual' || job.source==='batch',html:job.mode==='html',restUntil:settings.restEnabled && !earlyRecovery ? original.rest_until:null,
        serving:settings.singleAccount && original.observed_on===1 && this.single.isCurrent(job.account_key),
        onSample:count=>{job.samples=count;},verifyPlan,
        checkSubscription:async snapshot=>{
          if(snapshot.quota?.report?.plan){
            this.updateAccountStatus(key,snapshot);
            if(this.planConflicts.has(key))await this.reload();
            checkPlan();
          }
        },
        latestStatus:quota=>this.statusForQuota(job.account_key,quota),
        probeDisabled:this.probeDisabled,quotaSince:quotaHeldSince(db,job.account_key)},
      now:this.now,signal,render:this.render,stillCurrent,
      reserve:item=>reserveAttempt(db,job,item,this.now()),
      finishAttempt:(item,sample,extra)=>{
        if(item==='probe' && sample.code==='budget_violation')this.probeDisabled=true;
        const isolate=job.mode==='quality' && options.channel!=='bps' && sample.outcome==='fail' && canRecordFailure();
        withWrite(db,()=>{
          if(extra)db.query("UPDATE jobs SET options_json=json_insert(options_json,'$.items[#]',?) WHERE job_id=? AND state='running'").run(extra,job.job_id);
          db.query('UPDATE attempts SET result=?,wire_request_count=? WHERE job_id=? AND item=?').run(sample.code==='budget_violation' ? sample.code:sample.outcome,sample.wireRequestCount ?? null,job.job_id,item);
          if(isolate)db.query("INSERT OR IGNORE INTO holds VALUES (?,'quality',?,?)").run(job.account_key,job.rule_id,this.now());
        });
        if(isolate){
          for(const lease of this.single.leases)if(lease.key===job.account_key){
            hadTraffic=true;
            lease.controller?.abort();
          }
        }
      }});
    const finalCredential=initialCredential?.epoch ? await this.host.readCredentialEvidence(account).catch(()=>null):null;
    checkPlan();
    const credential=initialCredential?.epoch && finalCredential?.epoch===initialCredential.epoch ? finalCredential:null;
    return withWrite(db,()=>{
      if(!(result.category==='fail' && options.channel!=='bps'?canRecordFailure():stillCurrent())) throw Error('job_cancelled');
      const finished=this.now();
      const state=appState(db);
      const settingsNow=getSettings(db);
      const currentPlan=accountPlan(db,job.account_key,settingsNow);
      const cycle=job.mode==='quality' && options.channel!=='bps'
         ?observeCycle(db,job.account_key,currentPlan,result,finished,original)??updateCycle(db,job,currentPlan,result,finished,original,!!priorObservation):null;
      const firstFailure=cycle && result.category==='fail' && !priorObservation && original.quality!=='degraded';
      if(firstFailure && hadTraffic){
        for(const sample of result.evidence)if(sample.outcome==='fail')sample.reviewRequired=true;
      }
      let changed=false;
      const add=reason=>{changed=!!db.query('INSERT OR IGNORE INTO holds VALUES (?,?,?,?)').run(job.account_key,reason,job.rule_id,finished).changes || changed;};
      const remove=reason=>{changed=!!db.query('DELETE FROM holds WHERE account_key=? AND reason=?').run(job.account_key,reason).changes || changed;};
      const reason=result.skipReason;
      const snapshot=result.snapshot;
      if(snapshot)this.updateAccountStatus(job.account_key,snapshot);
      for(const hold of result.holdsToAdd) add(hold);
      for(const hold of result.holdsToRelease) remove(hold);
      if(!cycle?.observing)recordRecovery(db,job.account_key,result,finished);
      if(reason==='known_429') add('limit');
      if(cycle?.passed && snapshot?.cooldown==='clear') remove('limit');
      const windows=snapshot ? requiredWindows(snapshot.quota) : [];
      const quotaReady=windows.length>0 && windows.every(window=>['ok','unlimited'].includes(window.state)) &&
        withinCap(db,job.account_key,snapshot.quota) && quotaIsCurrent(snapshot.quota,this.statusByKey.get(job.account_key),finished);
      if(settingsNow.quotaProtection && (windows.some(window=>window.state==='full') || capReached(db,job.account_key,snapshot?.quota)))add('quota');
      if(quotaReady)remove('quota');
      const holds=holdsFor(db,job.account_key);
      const directVerdict=cycle && (cycle.passed || result.category==='fail' || result.holdsToAdd.includes('baseline'));
      const newRisk=changed || directVerdict;
      const manual=original.manual==='manual_on' && newRisk ? 'auto':original.manual;
      const rest=cycle?cycle.rest:original.rest_until;
      const nextQuota=Math.min(finished+60_000,...windows.filter(window=>window.state==='full' && window.resetAt>finished).map(window=>window.resetAt));
      const nextLimit=holds.includes('limit') ? snapshot?.until ?? finished+60_000 : null;
      const passed=!!cycle?.passed;
      const manualQuality=!!cycle && ['manual','batch'].includes(job.source);
      const importComplete=passed || (settingsNow.singleAccount || manualQuality) && cycle && result.category==='fail';
      db.query('UPDATE accounts SET quality=?,manual=?,risk_rev=risk_rev+?,rest_until=?,quota_check_at=?,limit_check_at=?,import_pending=CASE WHEN ? THEN 0 ELSE import_pending END WHERE account_key=?')
        .run(result.afterQuality,manual,Number(newRisk),rest,nextQuota,nextLimit,Number(importComplete),job.account_key);
      const row=getAccount(db,job.account_key);
      const wantsOff=holds.length>0 && manual!=='manual_on';
      const canRestore=!settingsNow.singleAccount && !row.import_pending && !holds.length && quotaReady && (inAccountHours(settingsNow,finished) || row.schedule_override)
        && (passed && (manualQuality || manual!=='manual_off') || manual==='auto' && row.owner==='plugin')
        && snapshot?.login==='ok' && snapshot?.cooldown==='clear' && (passed || snapshot.providerOn===true);
      const change=row.observed_on===1 && wantsOff || canRestore && (row.observed_on===0 || passed && row.manual==='manual_off');
      const pending=db.query("SELECT 1 FROM route_actions WHERE account_key=? AND status IN ('queued','prepared','sent','uncertain')").get(job.account_key);
      let actionStatus='none';
      const manualRecovery=passed && manualQuality;
      const manualFailure=manualQuality && result.category==='fail';
      if((settingsNow.enabled || manualRecovery || manualFailure || cycle?.observing && wantsOff) && !(settingsNow.singleAccount && wantsOff && holds.includes('quota')) && change && !pending) {
        const actionId=queueAction(db,{key:job.account_key,jobId:job.job_id,ruleId:job.rule_id,enabled:!wantsOff,origin:'auto',revision:row.intent_rev,epoch:this.epoch},finished);
        if(settingsNow.singleAccount)db.query("UPDATE route_actions SET reason_code='single' WHERE action_id=?").run(actionId);
        actionStatus='queued';
      }
      const visible=state.history_epoch===job.history_epoch;
      if(visible) appendHistory(db,job,{ruleId:job.rule_id,label:account.label,started,finished,category:result.category,beforeQuality:original.quality,afterQuality:result.afterQuality,beforeOn:row.observed_on,actionStatus,evidence:result.evidence},options);
      if(result.image && state.image_epoch===job.image_epoch) savePicture(db,job,result.image,options,finished,visible ? job.job_id:null);
      db.query("UPDATE jobs SET state='done',finished_at=?,lease_until=NULL WHERE job_id=?").run(finished,job.job_id);
      applyOAuthRound(db,job,row,result.authSamples,credential,result.evidence.every(item=>['gate_closed','not_sent'].includes(item.outcome)));
      if(job.mode==='html' && job.rule_id && settingsNow.htmlAuto && currentPlan.autoEnabled &&
        db.query("SELECT 1 FROM attempts WHERE job_id=? AND item='html'").get(job.job_id)){
        db.query('UPDATE rules SET next_html=? WHERE rule_id=? AND selected=1').run(finished+settingsNow.htmlMinutes*60000,job.rule_id);
        db.query("UPDATE jobs SET state='cancelled',finished_at=? WHERE account_key=? AND mode='html' AND source='scheduled' AND state='queued'").run(finished,job.account_key);
      }
      if(settingsNow.singleAccount)this.single.finish(job,cycle,result,finished,!!original.import_pending);
      if(cycle && result.category==='fail')for(const lease of this.single.leases)if(lease.key===job.account_key)lease.controller?.abort();
    });
  }

  routeSignal(urgent){
    if(this.controller.signal.aborted)return;
    this.routePending=Math.max(this.routePending||0,urgent?2:1);
    if(!this.ticking)return this.tick().catch(()=>{this.lastError='route_check_failed';});
  }

  listenRoutes(){
    if(!this.timer || !this.host.watchRoutes || this.controller.signal.aborted)return;
    const settings=getSettings(this.db);
    if(!settings.enabled || !settings.singleAccount || this.listening)return;
    const signal=AbortSignal.any([this.controller.signal,this.work.signal]);
    this.listening=this.host.watchRoutes(signal,urgent=>{
      if(!signal.aborted)this.routeSignal(urgent);
    }).catch(()=>{this.lastError='route_stream_failed';}).finally(()=>{
      this.listening=null;
      if(signal.aborted)this.listenRoutes();
    });
  }

  start() {
    if(this.timer) return;
    this.timer=setInterval(()=>{void this.tick().catch(()=>{this.lastError='tick_failed';});},1000);
    this.timer.unref?.();
    this.listenRoutes();
  }

  fillSlots() {
    if(this.controller.signal.aborted)return;
    const settings=getSettings(this.db);
    while(settings.singleAccount || this.running.size<settings.detectionConcurrency+settings.htmlConcurrency){
      const job=claim(this.db,this.epoch,this.now(),settings,this.activeAccounts);
      if(!job)break;
      this.monitor.preempt(job.account_key,settings.singleAccount);
      this.activeAccounts.set(job.account_key,job.mode);
      const controller=new AbortController();
      this.jobControllers.set(job,controller);
      const signals=[controller.signal,this.controller.signal];
      if(job.mode==='quality')signals.push(this.work.signal);
      const running=this.run(job,AbortSignal.any(signals)).catch(error=>{
        const state=error.message==='job_cancelled' ? 'cancelled':'interrupted';
        const finished=this.now();
        const changed=this.db.query("UPDATE jobs SET state=?,finished_at=?,lease_until=NULL WHERE job_id=? AND state='running' AND worker_epoch=?").run(state,finished,job.job_id,this.epoch).changes;
        const current=appState(this.db);
        const cancelled=!changed && this.db.query("SELECT 1 FROM jobs WHERE job_id=? AND worker_epoch=? AND state='cancelled' AND EXISTS(SELECT 1 FROM attempts WHERE job_id=jobs.job_id) AND NOT EXISTS(SELECT 1 FROM history WHERE run_id=jobs.job_id)").get(job.job_id,this.epoch);
        if((changed || cancelled) && ['manual','batch'].includes(job.source) && current.worker_epoch===this.epoch && current.history_epoch===job.history_epoch){
          const account=getAccount(this.db,job.account_key);
          const options=JSON.parse(this.db.query('SELECT options_json FROM jobs WHERE job_id=?').get(job.job_id).options_json);
          const attempts=this.db.query('SELECT item,result FROM attempts WHERE job_id=? ORDER BY reserved_at').all(job.job_id);
          const evidence=(attempts.length ? attempts.map(attempt=>({item:attempt.item,outcome:attempt.result??'unknown',code:attempt.result??state})) :
            (options.items??[]).map(item=>({item,outcome:'unknown',code:state})));
          evidence.push({item:'检测',outcome:'unknown',code:state});
          appendHistory(this.db,job,{ruleId:job.rule_id,label:account?.label??job.account_key,started:job.due_at??finished,finished,category:'skip',beforeQuality:account?.quality??null,afterQuality:account?.quality??null,beforeOn:account?.observed_on??null,actionStatus:'none',evidence},options);
        }
        this.lastError=state;
      }).finally(()=>{
        this.running.delete(running);
        this.activeAccounts.delete(job.account_key);
        this.jobControllers.delete(job);
        this.fillSlots();
      });
      this.running.add(running);
    }
  }

  async tick() {
    if(this.controller.signal.aborted)return;
    if(this.ticking){
      if(!getSettings(this.db).singleAccount){
        const now=this.now();
        this.schedule(now);
        if(this.host.capabilities.event5xx)promoteRestingEvents(this.db,now,null);
        this.fillSlots();
      }
      return;
    }
    this.ticking=true;
    const route=this.routePending;
    this.routePending=0;
    try {
      const now=this.now();
      this.cancelStaleJobs();
      const signal=this.work.signal;
      const waitingForReserve=this.syncProviderPool && !this.db.query('SELECT 1 FROM accounts WHERE present=1 AND (observed_on=1 OR host_reserve=1)').get();
      if(this.syncProviderPool && (now<this.poolRead || now-this.poolRead>=(waitingForReserve?2000:30000))){
        this.poolRead=now;
        await this.reload();
        if(this.controller.signal.aborted)return;
      }
      const settings=getSettings(this.db);
      queueImportStops(this.db,this.epoch,now);
      reconcileSwitches(this.db,this.epoch,now);
      applyAccountHours(this.db,settings,now,this.epoch);
      let available;
      if(settings.singleAccount){
        if(this.db.query("SELECT 1 FROM route_actions WHERE status='uncertain' AND dispatch_reason='single' AND desired_on=1 LIMIT 1").get() &&
          (this.uncertainRead==null || now<this.uncertainRead || now-this.uncertainRead>=1000)){
          this.uncertainRead=now;
          await this.reload();
        }
        if(route && settings.enabled && !signal.aborted)await reconcileDue(this,this.now(),{route});
        await reconcileDue(this,this.now());
        if(settings.enabled && !signal.aborted)available=await this.single.plan(this.now(),settings,signal);
        if(signal.aborted)return;
        this.schedule(now);
      }else{
        this.schedule(now);
        if(this.host.capabilities.event5xx)promoteRestingEvents(this.db,now,null);
        this.fillSlots();
        await reconcileDue(this,now);
      }
      if(this.controller.signal.aborted)return;
      if(!settings.singleAccount && settings.enabled && !signal.aborted && this.host.capabilities.event5xx && this.host.readEvents){
        const events=await this.host.readEvents(appState(this.db).feed_cursor,signal);
        if(signal.aborted)return;
        for(const {event,cursor} of events)consumeEvent(this.db,event,cursor,this.now());
      }
      if(now<this.lastMaintenance || now-this.lastMaintenance>=3000) {
        expireDeletions(this.db,now);
        prunePictures(this.db,now);
        this.lastMaintenance=now;
      }
      this.fillSlots();
      queueReserveStops(this.db,this.epoch,now);
      const actions=this.db.query("SELECT * FROM route_actions WHERE status='queued' ORDER BY desired_on,created_at,rowid LIMIT 20").all();
      for(const action of actions){
        if(this.controller.signal.aborted)break;
        const key=action.account_key;
        this.routingWrites.add(key);
        this.catalogRead?.add(key);
        const observing=this.db.query('SELECT 1 FROM quality_observations WHERE account_key=?').get(key);
        try{
          const independent=action.origin==='user' || action.schedule_action || observing || action.reason_code==='reserve';
          await dispatchAction(this,action,independent?this.controller.signal:signal);
        }
        finally{this.routingWrites.delete(key);}
        if(!action.desired_on && !this.loading && !this.controller.signal.aborted &&
          !this.db.query('SELECT 1 FROM accounts WHERE present=1 AND (observed_on=1 OR host_reserve=1)').get()){
          await this.reload();
        }
      }
      if(!this.controller.signal.aborted)reconcileSwitches(this.db,this.epoch,this.now());
      if(!signal.aborted){
        try{this.monitor.tick();}catch{this.lastError='monitor_failed';}
        if(settings.enabled && this.host.warmup && !this.warming && (settings.warmFive || settings.warmWeek)){
          this.warming=warmNext(this,signal).catch(()=>{this.lastError='warmup_failed';}).finally(()=>{this.warming=null;});
        }
        return available;
      }
    } finally {
      this.ticking=false;
      if(this.routePending)this.routeSignal(this.routePending===2);
    }
  }

  async stop() {
    clearInterval(this.timer);
    this.controller.abort();
    this.work.abort();this.admission.abort();
    await this.listening;
    this.db.query('UPDATE app_state SET paused=1 WHERE singleton=1 AND worker_epoch=?').run(this.epoch);
    await Promise.allSettled(this.running);
    await this.monitor.drain();
    await this.warming;
    while(this.ticking) await Bun.sleep(10);
  }

  configurationChanged() {
    this.work.abort();this.work=new AbortController();this.cancelStaleJobs();
    this.listenRoutes();
    const settings=getSettings(this.db);
    if(!settings.enabled || !settings.singleAccount){
      this.admission.abort();this.admission=new AbortController();
    }
  }

  cancelStaleJobs(){
    const now=this.now();
    for(const [job,controller] of this.jobControllers)if(!isCurrent(this.db,job,now)){
      controller.abort(isCurrent(this.db,job,now,true)?hoursClosed:undefined);
    }
  }
}
