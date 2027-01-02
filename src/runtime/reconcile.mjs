import { appState,getAccount,getRule,getSettings } from '../db/catalog.mjs';
import { withWrite } from '../db/open.mjs';
import { holdsFor,queueAction,quotaHeldSince } from './actions.mjs';
import { enqueue } from './queue.mjs';
import { accountPlan } from '../db/groups.mjs';
import { compatibleQuota,requiredWindows,quotaIsCurrent } from '../host/eligibility.mjs';
import { capReached,withinCap } from '../db/stability.mjs';
import { detectionAllowed,inAccountHours } from '../domain/account-schedule.mjs';
import {readCycle} from '../db/quality-cycle.mjs';

export async function reconcileDue(engine,time,{candidate=null,waitingScope=null,preparing=false,route=0}={}) {
  const {db,host,epoch}=engine;
  const signal=engine.work.signal;
  const state=appState(db);
  if(state.worker_epoch!==epoch || state.paused)return;
  const single=getSettings(db).singleAccount;
  const due=route?db.query(`SELECT a.*,r.rule_id,r.rule_rev FROM single_scope_state s JOIN accounts a ON a.account_key=s.current_key
    JOIN rules r USING(account_key) WHERE a.observed_on=1 AND a.present=1 AND r.selected=1 AND a.host_reserve=0 AND a.import_pending=0`).all():
    candidate?[candidate]:db.query(`SELECT a.*,r.rule_id,r.rule_rev FROM accounts a JOIN rules r USING(account_key) WHERE r.selected=1 AND a.present=1
    AND (NOT ? OR CASE WHEN ? IS NULL THEN a.observed_on=1 OR a.import_pending=1
      ELSE a.observed_on=0 AND a.manual<>'manual_off' AND
        coalesce((SELECT CAST(m.group_id AS TEXT) FROM group_members m WHERE m.account_key=a.account_key),'')=?
        AND (a.quality<>'healthy' OR EXISTS(SELECT 1 FROM holds h WHERE h.account_key=a.account_key AND h.reason<>'quota')
          OR EXISTS(SELECT 1 FROM quality_cycles c WHERE c.account_key=a.account_key AND c.phase='retry')) END)
    AND a.host_reserve=0
    AND (quota_check_at IS NULL OR quota_check_at<=? OR limit_check_at<=?) AND NOT EXISTS
    (SELECT 1 FROM jobs j WHERE j.account_key=a.account_key AND j.state='running'
      AND NOT (? AND a.observed_on=1 AND a.quality='healthy' AND j.mode='quality' AND j.source='scheduled' AND j.request_id IS NULL))
    ORDER BY CASE WHEN a.account_key IN (SELECT current_key FROM single_scope_state WHERE current_key IS NOT NULL) THEN 0 ELSE 1 END,COALESCE(quota_check_at,0),a.account_key LIMIT 2`).all(+single,waitingScope,waitingScope,time,time,+single);
  let live;
  if(route && due.length && host.quotaSnapshot){
    const keys=new Set(due.map(row=>row.account_key));
    const settings=getSettings(db);
    const accounts=engine.catalog.filter(account=>keys.has(account.accountKey)).map(account=>({
      ...account,model:accountPlan(db,account.accountKey,settings).model,
    }));
    live=await host.quotaSnapshot(accounts,{live:true,signal,urgent:route===2}).catch(()=>null);
    if(signal.aborted)return;
    if(!live && route===1)return;
  }
  for(const row of due) {
    if(signal.aborted)return;
    const key=row.account_key;
    const prior=holdsFor(db,key);
    if(!single && row.observed_on===1 && row.manual!=='manual_on' && (row.manual==='manual_off' || prior.includes('quality') || prior.includes('baseline')) &&
      !db.query("SELECT 1 FROM route_actions WHERE account_key=? AND status IN ('queued','prepared','sent','uncertain')").get(key)){
      queueAction(db,{key,enabled:false,origin:'auto',ruleId:row.rule_id,revision:row.intent_rev,epoch},time);
    }
    const settings=accountPlan(db,key,getSettings(db));
    const account=engine.catalog.find(entry=>entry.accountKey===key) ?? await host.readRouting(key).catch(()=>null);
    if(signal.aborted)return;
    if(!account) {db.query('UPDATE accounts SET quota_check_at=? WHERE account_key=?').run(time+60000,key);continue;}
    const serving=single && row.observed_on===1 && !row.import_pending;
    const refresh=!!candidate || serving || prior.includes('quota') || prior.includes('limit') ||
      !!(single && engine.statusByKey.get(key)?.quota?.lastKnownFull);
    let snapshot=live?.get(key);
    if(snapshot && !snapshot.quotaDenied){
      const quota=snapshot.quota,previous=engine.statusByKey.get(key);
      const unknown=requiredWindows(quota).some(window=>window.state==='unknown');
      const conflict=!compatibleQuota(previous?.quota?.report,quota.report);
      const full=quota.lastKnownFull || requiredWindows(quota).some(window=>window.state==='full') || capReached(db,key,quota);
      if(quota.lastKnownFull || conflict && (full || route===2) || unknown && route===2 && !full){
        const verified=await host.refreshAccountQuota?.(account,quotaHeldSince(db,key)).catch(()=>null);
        if(signal.aborted)return;
        if(verified)snapshot={...snapshot,quota:verified};
      }else if(route===1 && (!full && unknown || !quotaIsCurrent(quota,previous,engine.now())))continue;
    }
    if(!snapshot){
      snapshot=await host.eligibility(account,settings.model,{refresh,quotaSince:quotaHeldSince(db,key)}).catch(()=>null);
    }
    if(signal.aborted)return;
    if(!snapshot){
      if(route)continue;
      db.query(`UPDATE accounts SET quota_check_at=?,limit_check_at=CASE WHEN limit_check_at<=? THEN ? ELSE limit_check_at END
        WHERE account_key=? AND intent_rev=? AND risk_rev=?`).run(time+60000,time,time+60000,key,row.intent_rev,row.risk_rev);
      continue;
    }
    const outcome=withWrite(db,()=>{
      const actual=getAccount(db,key), rule=getRule(db,key), current=appState(db);
      if(route && (!actual?.observed_on || !engine.single.isCurrent(key) || !getSettings(db).singleAccount))return;
      if(current.paused || current.worker_epoch!==epoch || current.policy_rev!==state.policy_rev || !rule?.selected || rule.rule_rev!==row.rule_rev ||
        !actual?.present || actual.intent_rev!==row.intent_rev || actual.risk_rev!==row.risk_rev)return;
      const running=db.query("SELECT source,request_id FROM jobs WHERE account_key=? AND mode='quality' AND state='running'").get(key);
      if(running && (candidate || !serving || !engine.single.isCurrent(key) || actual.quality!=='healthy' ||
        running.source!=='scheduled' || running.request_id!==null))return;
      const readAt=snapshot.quota?.report?.readAt;
      const previous=engine.statusForQuota(key,snapshot.quota);
      const boundary=db.query('SELECT used_at FROM reset_boundaries WHERE account_key=?').get(key);
      if(boundary && !(readAt>boundary.used_at) || !compatibleQuota(previous?.quota?.report,snapshot.quota?.report) ||
        Number.isFinite(readAt) && (readAt>engine.now() || readAt<previous?.quotaReadAt)){
        if(single && serving && snapshot.quotaDenied)engine.single.rejectQuota(key);
        if(route)return;
        db.query('UPDATE accounts SET quota_check_at=?,limit_check_at=CASE WHEN limit_check_at<=? THEN ? ELSE limit_check_at END WHERE account_key=?').run(time+60000,time,time+60000,key);
        return;
      }
      const limitCleared=prior.includes('limit') && snapshot.cooldown==='clear' &&
        (engine.statusByKey.get(key)?.cooldown==='active' || prior.includes('quota'));
      if(single && serving && snapshot.quotaDenied)engine.single.rejectQuota(key);
      engine.updateAccountStatus(key,snapshot);
      const windows=requiredWindows(snapshot.quota);
      const full=windows.some(win=>win.state==='full') || capReached(db,key,snapshot.quota);
      const available=!route && windows.every(win=>['ok','unlimited'].includes(win.state)) && withinCap(db,key,snapshot.quota) &&
        quotaIsCurrent(snapshot.quota,engine.statusByKey.get(key),engine.now());
      const ready=snapshot.cooldown==='clear' && available && snapshot.login==='ok' && snapshot.providerOn===true;
      let changed=false;
      if(full && settings.quotaProtection) changed=!!db.query("INSERT OR IGNORE INTO holds VALUES (?,'quota',?,?)").run(key,rule.rule_id,time).changes;
      if(available)changed=!!db.query("DELETE FROM holds WHERE account_key=? AND reason='quota'").run(key).changes || changed;
      if(snapshot.cooldown==='active') changed=!!db.query("INSERT OR IGNORE INTO holds VALUES (?,'limit',?,?)").run(key,rule.rule_id,time).changes || changed;
      if((candidate || serving && actual.manual==='manual_on') && ready && actual.quality==='healthy' && prior.includes('limit')){
        changed=!!db.query("DELETE FROM holds WHERE account_key=? AND reason='limit'").run(key).changes || changed;
      }
      if(route && !changed)return;
      const nextQuota=Math.min(time+60000,...windows.filter(win=>full && win.resetAt>time).map(win=>win.resetAt));
      const holds=holdsFor(db,key);
      const plan=accountPlan(db,key,getSettings(db));
      const cycle=readCycle(db,key);
      const resting=plan.restEnabled && actual.rest_until>time;
      const followUp=cycle?.phase==='retry' || cycle?.phase==='degraded';
      const retryAt=followUp && !cycle.blocker ? rule.next_quality : null;
      let nextLimit=null;
      if(holds.includes('limit')){
        if(snapshot.until>time)nextLimit=snapshot.until;
        else if(snapshot.cooldown==='clear' && resting)nextLimit=actual.rest_until;
        else nextLimit=retryAt>time ? retryAt : time+60000;
      }
      const observing=!!db.query('SELECT 1 FROM quality_observations WHERE account_key=?').get(key);
      const manual=(changed || observing) && actual.manual==='manual_on' ? 'auto':actual.manual;
      db.query('UPDATE accounts SET quota_check_at=?,limit_check_at=?,manual=?,risk_rev=risk_rev+? WHERE account_key=?').run(nextQuota,nextLimit,manual,Number(changed),key);
      const overdueHealthy=cycle?.phase==='healthy' && rule.next_quality!==null && rule.next_quality<=time;
      const lateLimit=limitCleared || row.limit_check_at==null || row.limit_check_at<=time || overdueHealthy;
      if(candidate){
        if(ready && (!holds.length || preparing && actual.quality==='degraded' && holds.every(reason=>reason==='quality')))return 'ready';
        if(full || snapshot.cooldown==='active' || snapshot.login==='required' || snapshot.providerOn===false)return 'blocked';
        return 'unknown';
      }
      const upstreamWait=!!cycle?.blocker;
      const retryLimit=holds.includes('limit') && (followUp ? retryAt!==null && retryAt<=time : lateLimit);
      if(!settings.singleAccount && !observing && detectionAllowed(actual,plan,engine.now()) && !resting && (retryLimit || upstreamWait) &&
        ready && (plan.probe||plan.candy||plan.fingerprint) && plan.autoEnabled) {
        const pending=db.query("SELECT 1 FROM jobs WHERE account_key=? AND mode='quality' AND state IN ('queued','running')").get(key);
        if(!pending){
          enqueue(db,{key,source:'scheduled',mode:'quality',dedupe:`limit:${key}:${time}`},time);
          return;
        }
      }
      const pending=db.query("SELECT 1 FROM route_actions WHERE account_key=? AND status IN ('queued','prepared','sent','uncertain')").get(key);
      if(pending) return;
      const wantsOff=holds.length && manual!=='manual_on' && actual.observed_on===1;
      const wantsOn=!settings.singleAccount && !actual.import_pending && (!db.query('SELECT 1 FROM single_scope_parked WHERE account_key=?').get(key) || actual.quality==='healthy') && !holds.length && (inAccountHours(plan,engine.now()) || actual.schedule_override) && manual==='auto' && actual.owner==='plugin' && actual.observed_on===0 && available && snapshot.cooldown==='clear' && snapshot.login==='ok' && snapshot.providerOn===true;
      if(!settings.singleAccount && (wantsOff||wantsOn))queueAction(db,{key,enabled:!!wantsOn,origin:'auto',ruleId:rule.rule_id,revision:actual.intent_rev,epoch},time);
    });
    if(candidate)return outcome;
  }
}
