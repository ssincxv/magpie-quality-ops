import { appState, getAccount, getRule, getSettings, syncAccounts,restoreImportDue,clearImportCooldown } from '../db/catalog.mjs';
import { withWrite } from '../db/open.mjs';
import { appendHistory, savePicture, expireDeletions, prunePictures } from '../db/records.mjs';
import { enqueue, claim, reserveAttempt, isCurrent, once, mergeManualJob } from './queue.mjs';
import { dispatchAction, holdsFor, queueAction, queueImportStops, queueReserveStops, quotaHeldSince, resolveUncertain } from './actions.mjs';
import { runChecks } from './detect.mjs';
import { reconcileDue } from './reconcile.mjs';
import { applyOAuthRound } from '../domain/oauth401.mjs';
import { consumeEvent,promoteRestingEvents } from './events.mjs';
import { suggestedModel } from '../domain/settings.mjs';
import { UsageWindow } from './usage-window.mjs';
import {recordRecovery,recoveryCandidate,scheduleRecovery} from './quality-recovery.mjs';
import { accountPlan,qualityAccountKeys } from '../db/groups.mjs';
import { requiredWindows } from '../host/eligibility.mjs';
import { detectionAllowed,inAccountHours } from '../domain/account-schedule.mjs';
import { applyAccountHours } from './account-hours.mjs';
import {observeCycle,recalculateCycles,updateCycle} from '../db/quality-cycle.mjs';
import {noteStability} from '../db/stability.mjs';

export class Engine {
  constructor(db,host,{now=Date.now,render=null,syncProviderPool=null}={}) {
    this.db=db; this.host=host; this.now=now; this.render=render;
    this.controller=new AbortController();
    this.admission=new AbortController();
    this.work=new AbortController();
    this.window=new UsageWindow(this);
    this.epoch=withWrite(db,()=>{
      db.exec(`UPDATE app_state SET worker_epoch=worker_epoch+1,paused=0;
        UPDATE accounts SET owner='uncertain' WHERE account_key IN (SELECT account_key FROM route_actions WHERE status='sent');
        UPDATE route_actions SET status='uncertain',reason_code='restart_before_ack' WHERE status='sent';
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
      db.query('UPDATE quality_observations SET next_at=? WHERE next_at<=?').run(started+settings.observationMinutes*60000,started);
      recalculateCycles(db,settings,started,{restart:true});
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
    this.quotaRead=-Infinity;
    this.poolRead=-Infinity;
    this.syncProviderPool=syncProviderPool;
    this.probeDisabled=!!db.query("SELECT 1 FROM attempts WHERE item='probe' AND result='budget_violation' LIMIT 1").get();
  }

  updateAccountStatus(key,snapshot){
    const previous=this.statusByKey.get(key);
    const report=snapshot.quota?.report;
    let subscription=previous?.subscription;
    if(report?.plan && Number.isFinite(report.readAt) && (!subscription || report.readAt>=subscription.readAt)){
      subscription={plan:report.plan,readAt:report.readAt,paidUntil:report.plan.trim().toLowerCase()==='free'?null:report.paidUntil??null};
    }
    const previousRead=previous?.quotaReadAt;
    const outdated=Number.isFinite(report?.readAt) && Number.isFinite(previousRead) && report.readAt<previousRead;
    const resetCredits=snapshot.login==='required'?null:report?.resets && !outdated?report.resets:previous?.resetCredits;
    this.statusByKey.set(key,{...previous,...snapshot,subscription,resetCredits,
      quota:outdated?previous.quota:(snapshot.quota??previous?.quota),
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
      const rows=syncAccounts(this.db,listed,this.host.instance ?? 'lab',protectedRouting,this.now());
      resolveUncertain(this.db,listed,protectedRouting);
      this.syncProviderPool?.(this.db,rows,this.now());
      this.catalog=rows;
      if(this.host.quotaSnapshot && this.now()-this.quotaRead>=15000) {
        this.quotaRead=this.now();
        const snapshot=await this.host.quotaSnapshot(rows).catch(()=>new Map());
        if(stopped())throw Error('job_cancelled');
        for(const [key,value] of snapshot)this.updateAccountStatus(key,value);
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
      const available=this.db.query('SELECT account_key FROM rules JOIN accounts USING(account_key) WHERE selected=1 AND present=1').all().map(row=>row.account_key);
      if(source==='batch' && accountKeys!==undefined && (!Array.isArray(accountKeys) || accountKeys.some(key=>!available.includes(key))))throw Error('invalid_selection');
      const keys=source==='manual' ? [accountKey] : [...new Set(accountKeys??available)];
      if(!keys.length) throw Error('invalid_selection');
      const settings=getSettings(this.db);
      const now=this.now(),open=inAccountHours(settings,now);
      for(const key of keys){
        const account=getAccount(this.db,key);
        if(!open && !account?.schedule_override)throw Error('outside_account_hours');
      }
      if(!settings.model && this.catalog.length){
        const selected=new Set(this.db.query('SELECT account_key FROM rules WHERE selected=1').all().map(row=>row.account_key));
        const targets=selected.size ? this.catalog.filter(account=>selected.has(account.accountKey)) : this.catalog;
        const suggestion=suggestedModel(targets);
        if(suggestion.model)this.db.query('UPDATE app_state SET settings_json=?,config_rev=config_rev+1,policy_rev=policy_rev+1 WHERE singleton=1').run(JSON.stringify({...settings,...suggestion}));
      }
      let targets=keys;
      if(mode==='quality'){
        targets=keys.filter(key=>{
          const plan=accountPlan(this.db,key,settings);
          return plan.probe || plan.candy || plan.fingerprint;
        });
        if(!targets.length)throw Error('invalid_methods');
      }
      return {requestId,jobIds:targets.map(key=>{
        const shared=mergeManualJob(this.db,key,mode,requestId,now,source);
        if(mode!=='html' || shared)this.db.query(`UPDATE jobs SET state='cancelled',finished_at=? WHERE account_key=?
          AND state='queued' AND mode=? AND source='scheduled' AND job_id IS NOT ?`).run(now,key,mode==='html'?'html':'quality',shared);
        return shared??enqueue(this.db,{key,source,mode,requestId,dedupe:`command:${requestId}:${key}`},now);
      })};
    });
  }

  schedule(now,windowKeys=null) {
    const settings=getSettings(this.db),open=inAccountHours(settings,now);
    withWrite(this.db,()=>{
      const deadline=now+settings.observationMinutes*60000;
      this.db.query('UPDATE quality_observations SET next_at=? WHERE next_at>?').run(deadline,deadline);
      for(const [column,mode,minutes] of [['next_quality','quality',settings.qualityMinutes],['next_html','html',settings.htmlMinutes]]) {
        if(mode==='quality' && !settings.enabled)continue;
        const dueColumn=mode==='quality'?'coalesce(observation.next_at,rules.next_quality)':'rules.next_html';
        const rows=this.db.query(`SELECT rules.*,accounts.rest_until,accounts.import_ready_at,accounts.import_pending,accounts.observed_on,accounts.schedule_override,cycle.phase,cycle.blocker,observation.next_at AS observation_due,${dueColumn} AS due
          FROM rules JOIN accounts USING(account_key) LEFT JOIN quality_cycles cycle USING(account_key)
          LEFT JOIN quality_observations observation USING(account_key) WHERE selected=1 AND present=1 AND ${dueColumn}<=?
          AND (? OR accounts.schedule_override=1)
          AND (? OR observation.next_at IS NOT NULL OR NOT EXISTS(SELECT 1 FROM holds h WHERE h.account_key=accounts.account_key AND h.reason='limit'))
          AND accounts.host_reserve=0`).all(now,+open,+(mode==='html'));
        for(const rule of rows) {
          const due=rule.due;
          const observing=mode==='quality' && rule.observation_due!==null;
          if(!detectionAllowed(rule,settings,now))continue;
          if(mode==='quality' && rule.blocker && !observing)continue;
          if(observing){
            const status=this.statusByKey.get(rule.account_key);
            if(status?.login==='required' || status?.cooldown==='active' || status?.quota && requiredWindows(status.quota).some(window=>window.state==='full'))continue;
          }
          const firstImport=windowKeys && rule.import_ready_at!==null && (mode==='quality' && rule.import_pending
            ? !this.db.query('SELECT 1 FROM recovery_checks WHERE account_key=?').get(rule.account_key)
            : !this.db.query(`SELECT 1 FROM jobs WHERE account_key=? AND mode=? AND state='done'`).get(rule.account_key,mode));
          const followUp=mode==='quality' && (observing || ['retry','degraded'].includes(rule.phase) || rule.import_pending && rule.phase==='pending');
          if(windowKeys && !firstImport && !followUp && (mode==='quality' || !windowKeys.has(rule.account_key)))continue;
          const plan=accountPlan(this.db,rule.account_key,settings);
          const enabled=plan.autoEnabled && (mode==='html' ? plan.htmlAuto : plan.probe||plan.candy||plan.fingerprint);
          const resting=mode==='quality' && !observing && settings.restEnabled && rule.rest_until>now;
          const pending=this.db.query(`SELECT 1 FROM jobs WHERE account_key=? AND mode=? AND state IN ('queued','running') LIMIT 1`).get(rule.account_key,mode);
          if(enabled && !resting && !pending) enqueue(this.db,{key:rule.account_key,source:'scheduled',mode,dedupe:`scheduled:${rule.rule_id}:${rule.rule_rev}:${mode}:${due}:${this.epoch}`},now);
          if(observing){
            if(enabled && !pending)this.db.query('UPDATE quality_observations SET next_at=? WHERE account_key=?').run(now+plan.observationMinutes*60000,rule.account_key);
          }else this.db.query(`UPDATE rules SET ${column}=? WHERE rule_id=?`).run(enabled ? resting ? rule.rest_until : now+minutes*60000:null,rule.rule_id);
        }
      }
    });
  }

  async run(job,signal) {
    const db=this.db;
    const stillCurrent=()=>!signal.aborted && isCurrent(db,job,this.now());
    const options=JSON.parse(job.options_json);
    const settings={...accountPlan(db,job.account_key,getSettings(db)),model:options.model,effort:options.effort};
    const account=(await this.reload()).find(row=>row.accountKey===job.account_key);
    if(!account || !stillCurrent()) throw Error('job_cancelled');
    const original=getAccount(db,job.account_key);
    const started=this.now();
    const priorQuota=this.statusByKey.get(job.account_key)?.quota;
    const priorObservation=db.query('SELECT started_at FROM quality_observations WHERE account_key=?').get(job.account_key);
    const load=[...this.window.sessions.values()].filter(lease=>lease.key===job.account_key && !lease.native).reduce((sum,lease)=>sum+lease.inflight,0);
    let earlyRecovery=false;
    if(options.recovery){
      const candidate=recoveryCandidate(this,started,getSettings(db));
      if(candidate?.key!==job.account_key)throw Error('job_cancelled');
      earlyRecovery=candidate.reason==='shortage';
      db.query('UPDATE recovery_checks SET checked_at=? WHERE account_key=?').run(started,job.account_key);
    }
    const supportsCredentialEvidence=job.mode==='quality' && options.channel!=='bps' && account.kind==='oauth'
      && this.host.capabilities.credentialEvidence && typeof this.host.readCredentialEvidence==='function';
    const initialCredential=supportsCredentialEvidence ? await this.host.readCredentialEvidence(account).catch(()=>null):null;
    const result=await runChecks({db,host:this.host,account,settings,items:options.items,before:original.quality,channel:options.channel,
      context:{manual:job.source==='manual' || job.source==='batch',html:job.mode==='html',restUntil:settings.restEnabled && !earlyRecovery ? original.rest_until:null,probeDisabled:this.probeDisabled,quotaSince:quotaHeldSince(db,job.account_key)},
      now:this.now,signal,render:this.render,stillCurrent,
      reserve:item=>reserveAttempt(db,job,item,this.now()),
      finishAttempt:(item,sample)=>{
        if(item==='probe' && sample.code==='budget_violation')this.probeDisabled=true;
        const isolate=job.mode==='quality' && options.channel!=='bps' && sample.outcome==='fail' && stillCurrent();
        withWrite(db,()=>{
          db.query('UPDATE attempts SET result=?,wire_request_count=? WHERE job_id=? AND item=?').run(sample.code==='budget_violation' ? sample.code:sample.outcome,sample.wireRequestCount ?? null,job.job_id,item);
          if(isolate)db.query("INSERT OR IGNORE INTO holds VALUES (?,'quality',?,?)").run(job.account_key,job.rule_id,this.now());
        });
        if(isolate){
          for(const lease of this.window.sessions.values())if(lease.key===job.account_key)lease.controller?.abort();
        }
      }});
    const finalCredential=initialCredential?.epoch ? await this.host.readCredentialEvidence(account).catch(()=>null):null;
    const credential=initialCredential?.epoch && finalCredential?.epoch===initialCredential.epoch ? finalCredential:null;
    return withWrite(db,()=>{
      if(!stillCurrent()) throw Error('job_cancelled');
      const finished=this.now();
      const state=appState(db);
      const settingsNow=getSettings(db);
      const currentPlan=accountPlan(db,job.account_key,settingsNow);
      const cycle=job.mode==='quality' && options.channel!=='bps'
         ?observeCycle(db,job.account_key,currentPlan,result,finished,original)??updateCycle(db,job,currentPlan,result,finished,original):null;
      const firstFailure=cycle && result.category==='fail' && !priorObservation && original.quality!=='degraded';
      if(firstFailure && load>0){
        for(const sample of result.evidence)if(sample.outcome==='fail')sample.reviewRequired=true;
      }
      if(cycle)noteStability(db,job.account_key,priorQuota,cycle.first || !priorObservation && result.category==='fail'?'first_failure':
        priorObservation && cycle.passed?'recovered':cycle.passed?'healthy':result.category==='fail'?'failure':'censored',{
        source:job.source,model:options.model,effort:options.effort,methods:options.items,load,
        timeZone:settingsNow.timeZone,accountHours:inAccountHours(settingsNow,started),
        recoveryMs:priorObservation && cycle.passed?finished-priorObservation.started_at:null,
        reviewRequired:!!firstFailure && load>0,
      },started,finished,settingsNow);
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
      if(['quota5h_full','quota_week_full','quota_month_full'].includes(reason) && settingsNow.quotaProtection) add('quota');
      const windows=snapshot ? requiredWindows(snapshot.quota) : [];
      if(windows.length && windows.every(window=>['ok','unlimited'].includes(window.state))) remove('quota');
      const holds=holdsFor(db,job.account_key);
      const directVerdict=cycle && (cycle.passed || result.category==='fail' || result.holdsToAdd.includes('baseline'));
      const newRisk=changed || directVerdict;
      const manual=original.manual==='manual_on' && newRisk ? 'auto':original.manual;
      const rest=cycle?cycle.rest:original.rest_until;
      const nextQuota=Math.min(finished+60_000,...windows.filter(window=>window.state==='full' && window.resetAt>finished).map(window=>window.resetAt));
      const nextLimit=holds.includes('limit') ? snapshot?.until ?? finished+60_000 : null;
      const passed=!!cycle?.passed;
      const manualQuality=!!cycle && ['manual','batch'].includes(job.source);
      const importComplete=passed || manualQuality && (result.category==='fail' || cycle.partial && original.quality==='degraded');
      db.query('UPDATE accounts SET quality=?,manual=?,risk_rev=risk_rev+?,rest_until=?,quota_check_at=?,limit_check_at=?,import_pending=CASE WHEN ? THEN 0 ELSE import_pending END WHERE account_key=?')
        .run(result.afterQuality,manual,Number(newRisk),rest,nextQuota,nextLimit,Number(importComplete),job.account_key);
      const row=getAccount(db,job.account_key);
      const wantsOff=holds.length>0 && manual!=='manual_on';
      const canRestore=!cycle?.partial && !row.import_pending && !holds.length && (inAccountHours(settingsNow,finished) || row.schedule_override) && (passed || manual==='auto' && row.owner==='plugin')
        && snapshot?.login==='ok' && snapshot?.cooldown==='clear' && (passed || snapshot.providerOn===true);
      const change=row.observed_on===1 && wantsOff || canRestore && (row.observed_on===0 || passed && row.manual==='manual_off');
      const pending=db.query("SELECT 1 FROM route_actions WHERE account_key=? AND status IN ('queued','prepared','sent','uncertain')").get(job.account_key);
      let actionStatus='none';
      const manualRecovery=passed && manualQuality;
      const manualFailure=manualQuality && result.category==='fail';
      if((settingsNow.enabled || manualRecovery || manualFailure || cycle?.observing && wantsOff) && change && !pending) {
        queueAction(db,{key:job.account_key,jobId:job.job_id,ruleId:job.rule_id,enabled:!wantsOff,origin:'auto',revision:row.intent_rev,epoch:this.epoch},finished);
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
      if(cycle && (!cycle.partial || cycle.due>finished)){
        this.window.record(job,cycle.partial?'partial':result.category,finished,(cycle.due??finished+settingsNow.qualityMinutes*60000)-finished);
      }
      if(cycle && result.category==='fail')for(const lease of this.window.sessions.values())if(lease.key===job.account_key)lease.controller?.abort();
    });
  }

  start() {
    if(this.timer) return;
    this.timer=setInterval(()=>{void this.tick().catch(()=>{this.lastError='tick_failed';});},1000);
    this.timer.unref?.();
  }

  fillSlots() {
    if(this.controller.signal.aborted)return;
    const settings=getSettings(this.db);
    while(this.running.size<settings.detectionConcurrency+settings.htmlConcurrency){
      const job=claim(this.db,this.epoch,this.now(),settings,this.activeAccounts);
      if(!job)break;
      this.activeAccounts.set(job.account_key,job.mode);
      const controller=new AbortController();
      this.jobControllers.set(job,controller);
      const signals=[controller.signal,this.controller.signal];
      if(job.mode==='quality')signals.push(this.work.signal);
      const running=this.run(job,AbortSignal.any(signals)).catch(error=>{
        const state=error.message==='job_cancelled' ? 'cancelled':'interrupted';
        const finished=this.now();
        const changed=this.db.query("UPDATE jobs SET state=?,finished_at=?,lease_until=NULL WHERE job_id=? AND state='running' AND worker_epoch=?").run(state,finished,job.job_id,this.epoch).changes;
        if(changed && ['manual','batch'].includes(job.source)){
          const account=getAccount(this.db,job.account_key);
          const options=JSON.parse(job.options_json??'{}');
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
      if(!getSettings(this.db).dynamicWindow){
        const now=this.now();
        this.schedule(now);
        if(this.host.capabilities.event5xx)promoteRestingEvents(this.db,now,null);
        this.fillSlots();
      }
      return;
    }
    this.ticking=true;
    try {
      const now=this.now();
      this.cancelStaleJobs();
      const signal=this.work.signal;
      const waitingForReserve=this.syncProviderPool && !this.db.query('SELECT 1 FROM accounts WHERE present=1 AND (observed_on=1 OR host_reserve=1)').get();
      if(this.syncProviderPool && now-this.poolRead>=(waitingForReserve?2000:30000)){
        this.poolRead=now;
        await this.reload();
        if(this.controller.signal.aborted)return;
      }
      const settings=getSettings(this.db);
      queueImportStops(this.db,this.epoch,now);
      applyAccountHours(this.db,settings,now,this.epoch);
      if(settings.enabled && settings.dynamicWindow){
        this.window.syncPolicy();
        await this.window.observe(now,settings,signal);
        if(signal.aborted || this.controller.signal.aborted)return;
      }
      const keys=settings.enabled && settings.dynamicWindow ? this.window.plan(now,settings) : null;
      this.schedule(now,keys);
      if(this.host.capabilities.event5xx)promoteRestingEvents(this.db,now,keys);
      this.fillSlots();
      await reconcileDue(this,now,keys);
      if(this.controller.signal.aborted)return;
      if(settings.enabled && !signal.aborted && this.host.capabilities.event5xx && this.host.readEvents){
        const events=await this.host.readEvents(appState(this.db).feed_cursor,signal);
        if(signal.aborted)return;
        for(const {event,cursor} of events)consumeEvent(this.db,keys && !keys.has(event?.accountKey)?null:event,cursor,this.now());
      }
      if(now-this.lastMaintenance>=3000) {
        expireDeletions(this.db,now);
        withWrite(this.db,()=>prunePictures(this.db,now));
        this.lastMaintenance=now;
      }
      this.fillSlots();
      queueReserveStops(this.db,this.epoch,now);
      const actions=this.db.query("SELECT * FROM route_actions WHERE status='queued' ORDER BY created_at,rowid LIMIT 20").all();
      for(const action of actions){
        if(this.controller.signal.aborted)break;
        const key=action.account_key;
        this.routingWrites.add(key);
        this.catalogRead?.add(key);
        const observing=this.db.query('SELECT 1 FROM quality_observations WHERE account_key=?').get(key);
        try{
          const independent=action.origin==='user' || action.schedule_action || observing || action.reason_code==='reserve';
          const result=await dispatchAction(this.db,this.host,action,this.epoch,independent?this.controller.signal:signal,this.now);
          if(result==='reserve_closed')this.window.cooling.set(key,this.now()+settings.qualityMinutes*60000);
        }
        finally{this.routingWrites.delete(key);}
        if(!action.desired_on && !this.loading && !this.controller.signal.aborted &&
          !this.db.query('SELECT 1 FROM accounts WHERE present=1 AND (observed_on=1 OR host_reserve=1)').get()){
          await this.reload();
        }
      }
      if(settings.dynamicWindow && !signal.aborted && !appState(this.db).paused){
        scheduleRecovery(this,this.now(),getSettings(this.db));this.fillSlots();
      }
    } finally { this.ticking=false; }
  }

  async stop() {
    clearInterval(this.timer);
    this.controller.abort();
    this.work.abort();this.window.reset();
    this.db.query('UPDATE app_state SET paused=1 WHERE singleton=1 AND worker_epoch=?').run(this.epoch);
    await Promise.allSettled(this.running);
    while(this.ticking) await Bun.sleep(10);
  }

  configurationChanged() {
    this.work.abort();this.work=new AbortController();this.cancelStaleJobs();
    const settings=getSettings(this.db);
    if(!settings.enabled || !settings.dynamicWindow){
      this.admission.abort();this.admission=new AbortController();this.window.reset();
    }else{
      this.window.syncPolicy();
    }
  }

  cancelStaleJobs(){
    for(const [job,controller] of this.jobControllers)if(!isCurrent(this.db,job,this.now()))controller.abort();
  }
}
