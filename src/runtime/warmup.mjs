import {appState,getSettings} from '../db/catalog.mjs';
import {modelIssue} from '../domain/settings.mjs';
import {accountPlan} from '../db/groups.mjs';
import {detectionAllowed} from '../domain/account-schedule.mjs';
import {preflight,quotaIsCurrent} from '../host/eligibility.mjs';
import {withinCap} from '../db/stability.mjs';

const minute=60000;
const periods=[['five','warmFive',300*minute],['week','warmWeek',10080*minute]];

export async function warmNext(engine,signal){
  const {db,host,now}=engine;
  const time=now();
  const task=db.query(`SELECT * FROM warmups WHERE enabled=1 AND (checked_at IS NULL OR checked_at<=? OR checked_at>?)
    ORDER BY checked_at,account_key LIMIT 1`).get(time-minute,time);
  if(!task)return;
  const key=task.account_key;
  db.query('UPDATE warmups SET checked_at=? WHERE account_key=?').run(time,key);
  const target=engine.catalog.find(row=>row.accountKey===key);
  if(!target?.pin || !target.user || target.kind!=='oauth' || target.provider!=='codex')return;
  let settings=accountPlan(db,key,getSettings(db));
  const allowed=()=>{
    const state=appState(db),plan=accountPlan(db,key,getSettings(db));
    if(signal.aborted || state.paused || state.worker_epoch!==engine.epoch || !plan.enabled || !plan.autoEnabled || !plan.model ||
      plan.planRevision!==settings.planRevision || plan.profileActive && modelIssue(plan,target) || plan.model!==settings.model || plan.warmFive!==settings.warmFive || plan.warmWeek!==settings.warmWeek || !(plan.warmFive || plan.warmWeek))return false;
    const row=db.query(`SELECT a.* FROM accounts a JOIN warmups USING(account_key) WHERE account_key=? AND warmups.enabled=1
      AND present=1 AND manual!='manual_off' AND owner!='uncertain' AND import_pending=0 AND quality!='degraded'
      AND NOT EXISTS(SELECT 1 FROM jobs WHERE account_key=a.account_key AND state IN ('queued','running'))
      AND NOT EXISTS(SELECT 1 FROM holds WHERE account_key=a.account_key AND reason NOT IN ('quota','limit'))`).get(key);
    return !!row && !(plan.restEnabled && row.rest_until>now()) && detectionAllowed(row,plan,now()) &&
      engine.catalog.filter(entry=>entry.user?.toLowerCase()===target.user.toLowerCase()).length===1 &&
      engine.catalog.some(entry=>entry.accountKey===key && entry.pin===target.pin && entry.user===target.user);
  };
  if(!allowed())return;
  let snapshot=await host.eligibility(target,settings.model,{refresh:true});
  if(snapshot.quota?.report?.plan && !signal.aborted){
    engine.updateAccountStatus(key,snapshot);
    const current=accountPlan(db,key,getSettings(db));
    if(settings.planRevision!==current.planRevision){
      const previousModel=settings.model;
      settings=current;
      if(!allowed())return;
      if(previousModel!==settings.model)snapshot=await host.eligibility(target,settings.model,{refresh:true});
    }
  }
  const previous=engine.statusByKey.get(key);
  const {quota}=snapshot;
  if(!allowed() || !snapshot.providerOn || preflight(snapshot) || !Number.isFinite(quota.report?.readAt) ||
    !quotaIsCurrent(quota,engine.statusForQuota(key,quota),now()) || !withinCap(db,key,quota) || quota.report.readAt<=task.sent_at)return;
  const idle=(reading,[kind,flag,duration])=>{
    const window=reading[kind];
    return settings[flag] && window?.state==='ok' && window.used===0 &&
      Number.isFinite(window.resetAt) && Math.abs(window.resetAt-reading.report.readAt-duration)<=30000 &&
      !(task[kind+'_at']>now()-duration);
  };
  const due=periods.filter(period=>idle(quota,period));
  if(!due.length)return;
  const stamp=now();
  const sentAt=kind=>due.some(([name])=>name===kind)?stamp:task[kind+'_at'];
  const claimed=db.query(`UPDATE warmups SET five_at=?,week_at=?,sent_at=?,result='pending'
    WHERE account_key=? AND enabled=1 AND checked_at=? AND sent_at IS ?`).run(sentAt('five'),sentAt('week'),stamp,key,time,task.sent_at);
  if(!claimed.changes)return;
  let dispatched=false;
  const beforeSend=()=>{
    if(!allowed())return false;
    if(db.query("SELECT 1 FROM holds WHERE account_key=? AND reason IN ('quota','limit') AND since_at>=?").get(key,quota.report.readAt))return false;
    const latest=engine.statusByKey.get(key);
    const status=latest && latest!==previous?latest:snapshot;
    const reading=status.quota;
    return !!status.providerOn && Number.isFinite(reading?.report?.readAt) && reading.report.readAt>=quota.report.readAt &&
      !preflight(status) && quotaIsCurrent(reading,engine.statusForQuota(key,reading),now()) &&
      withinCap(db,key,reading) && due.every(period=>idle(reading,period));
  };
  const ok=await host.warmup(target,settings.model,signal,beforeSend,()=>{dispatched=true;}).catch(()=>dispatched?false:null);
  if(ok===null){
    db.query('UPDATE warmups SET five_at=?,week_at=?,sent_at=?,result=NULL WHERE account_key=? AND sent_at=?')
      .run(task.five_at,task.week_at,task.sent_at,key,stamp);
    return;
  }
  db.query('UPDATE warmups SET result=? WHERE account_key=? AND sent_at=?').run(ok?'ok':'failed',key,stamp);
}
