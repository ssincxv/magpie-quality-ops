import { createHash } from 'node:crypto';
import { appState, getAccount, getRule, getSettings } from '../db/catalog.mjs';
import { withWrite } from '../db/open.mjs';
import { accountPlan, accountScope } from '../db/groups.mjs';
import { detectionAllowed,inAccountHours } from '../domain/account-schedule.mjs';

export function onceWithState(db, requestId, payload, now, operation) {
  if (typeof requestId !== 'string' || !/^[\w:-]{1,128}$/.test(requestId)) throw Error('invalid_request_id');
  const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key,canonical(value[key])])) : value;
  const signature=createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex');
  return withWrite(db, () => {
    const existing=db.query('SELECT * FROM commands WHERE request_id=?').get(requestId);
    if (existing) {
      if (existing.fingerprint !== signature) throw Error('request_conflict');
      return {created:false,reply:JSON.parse(existing.reply_json)};
    }
    db.query('INSERT INTO commands(request_id,fingerprint,created_at) VALUES (?,?,?)').run(requestId,signature,now);
    const reply=operation();
    db.query('UPDATE commands SET reply_json=? WHERE request_id=?').run(JSON.stringify(reply),requestId);
    return {created:true,reply};
  });
}

export function once(db, requestId, payload, now, operation) {
  return onceWithState(db,requestId,payload,now,operation).reply;
}

export function enqueue(db, {key,source,mode,dedupe,requestId=null,recovery}, now, plan) {
  const state=appState(db);
  const account=getAccount(db,key);
  const rule=getRule(db,key);
  if (!account?.present || (source !== 'manual' && !rule?.selected)) throw Error('invalid_selection');
  const settings=plan??accountPlan(db,key,getSettings(db));
  if((source==='scheduled' || source==='event') && !settings.autoEnabled)throw Error('group_paused');
  const requested=mode === 'quality' ? ['probe','candy','fingerprint'].filter(item => settings[item]) : [mode];
  if (!requested.length || requested.some(item => !['probe','candy','fingerprint','html'].includes(item))) throw Error('invalid_mode');
  const previous=db.query('SELECT job_id FROM jobs WHERE dedupe_key=?').get(dedupe);
  if (previous) return previous.job_id;
  const id=crypto.randomUUID();
  db.query(`INSERT INTO jobs(job_id,account_key,rule_id,request_id,dedupe_key,source,mode,state,config_rev,policy_rev,rule_rev,intent_rev,history_epoch,image_epoch,options_json,due_at)
    VALUES(?,?,?,?,?,?,?,'queued',?,?,?,?,?,?,?,?)`).run(id,key,rule?.rule_id ?? null,requestId,dedupe,source,mode === 'html' ? 'html':'quality',state.config_rev,state.policy_rev,rule?.rule_rev ?? null,account.intent_rev,state.history_epoch,state.image_epoch,JSON.stringify({items:requested,requestedMode:mode,plan:settings.subscriptionPlan,model:settings.model,effort:settings.effort,recovery}),now);
  return id;
}

function batchIds(job){
  return JSON.parse(job.options_json).batchIds??(job.source==='batch'?[job.request_id]:[]);
}

function setBatchIds(db,job,ids){
  db.query("UPDATE jobs SET options_json=json_set(options_json,'$.batchIds',json(?)) WHERE job_id=?").run(JSON.stringify(ids),job.job_id);
}

export function finishQualityBatches(db,jobId,scope,time){
  const finished=new Set(batchIds(db.query('SELECT source,request_id,options_json FROM jobs WHERE job_id=?').get(jobId)));
  if(!finished.size)return false;
  const queued=db.query(`SELECT job_id,source,request_id,options_json FROM jobs WHERE mode='quality' AND state='queued'
    AND (source='batch' OR json_type(options_json,'$.batchIds')='array')
    AND coalesce((SELECT CAST(group_id AS TEXT) FROM group_members WHERE account_key=jobs.account_key),'')=?`).all(scope);
  for(const job of queued){
    const ids=batchIds(job),remaining=ids.filter(id=>!finished.has(id));
    if(remaining.length===ids.length)continue;
    if(!remaining.length && job.source==='batch'){
      db.query("UPDATE jobs SET state='cancelled',finished_at=? WHERE job_id=?").run(time,job.job_id);
    }else setBatchIds(db,job,remaining);
  }
  return true;
}

export function mergeManualJob(db,key,item,requestId,now,source='manual',plan=accountPlan(db,key,getSettings(db)),predecessor=null) {
  const wanted=item==='quality'?['probe','candy','fingerprint'].filter(method=>plan[method]):[item];
  const job=db.query(`SELECT j.job_id,j.source,j.state,j.request_id,j.options_json FROM jobs j
    JOIN accounts a USING(account_key) LEFT JOIN rules r USING(account_key) JOIN app_state s ON s.singleton=1
    WHERE j.account_key=? AND j.mode=? AND (j.state='queued' OR j.state='running') AND a.present=1
      AND (j.source='manual' OR r.selected=1)
      AND j.policy_rev=s.policy_rev AND j.intent_rev=a.intent_rev AND j.rule_rev IS r.rule_rev
      AND (j.state='queued' OR j.worker_epoch=s.worker_epoch)
      AND coalesce(json_extract(j.options_json,'$.channel'),'direct')='direct'
      AND NOT EXISTS(SELECT value FROM json_each(?) EXCEPT SELECT value FROM json_each(j.options_json,'$.items'))
    ORDER BY j.state='running' DESC,j.source='manual' DESC,j.due_at,j.rowid LIMIT 1`).get(key,item==='html'?'html':'quality',JSON.stringify(wanted));
  if(!job)return null;
  if(predecessor && db.query(`SELECT 1 FROM jobs earlier JOIN jobs candidate
    WHERE earlier.job_id=? AND candidate.job_id=? AND (candidate.state='running' OR
      (earlier.state='queued' AND (candidate.due_at,candidate.rowid)<(earlier.due_at,earlier.rowid)))`).get(predecessor,job.job_id))return null;
  if(job.source==='batch' && source==='manual' && job.state==='queued'){
    setBatchIds(db,job,batchIds(job));
    db.query("UPDATE jobs SET source='manual',request_id=? WHERE job_id=?").run(requestId,job.job_id);
  }else if(job.state==='queued' && ['scheduled','event'].includes(job.source)){
    db.query(`UPDATE jobs SET source=?,request_id=?,due_at=?,options_json=CASE WHEN source='scheduled'
      THEN json_set(json_remove(options_json,'$.recovery'),'$.items',json(?),'$.requestedMode',?) ELSE options_json END WHERE job_id=?`)
      .run(source,requestId,now,JSON.stringify(wanted),item,job.job_id);
  }else if(job.state==='running'){
    db.query('UPDATE jobs SET request_id=? WHERE job_id=? AND request_id IS NULL').run(requestId,job.job_id);
  }
  if(plan.singleAccount && source==='batch' && item==='quality'){
    setBatchIds(db,job,[...batchIds(job),requestId]);
  }
  return job.job_id;
}

const jobScope=`coalesce((SELECT CAST(m.group_id AS TEXT) FROM group_members m WHERE m.account_key=j.account_key),'')`;
const jobWindow=`EXISTS(SELECT 1 FROM accounts a WHERE a.account_key=j.account_key AND (? OR a.schedule_override=1)
  AND (a.import_pending=0 OR a.observed_on=0)
  AND (j.source IN ('manual','batch') OR a.import_ready_at IS NULL OR a.import_ready_at<=?))`;

export function pendingQualityJob(db,settings,now){
  return db.query(`SELECT 1 FROM jobs j JOIN accounts a ON a.account_key=j.account_key AND a.present=1
    WHERE j.mode='quality' AND (j.state='running' OR j.state='queued' AND j.due_at<=?) AND ${jobWindow} LIMIT 1`)
    .get(now,+inAccountHours(settings,now),now);
}

export function pendingScopeJob(db,scope,settings,now){
  return db.query(`SELECT j.mode FROM jobs j JOIN accounts a ON a.account_key=j.account_key AND a.present=1
    WHERE (j.state='running' OR j.state='queued' AND j.due_at<=?) AND ${jobWindow} AND ${jobScope}=?
    ORDER BY j.mode='quality' DESC LIMIT 1`).get(now,+inAccountHours(settings,now),now,scope);
}

export function claim(db, epoch, now, settings=getSettings(db), activeAccounts=new Map()) {
  return withWrite(db, () => {
    const state=appState(db);
    if (state.worker_epoch !== epoch) return null;
    const busy=new Map(activeAccounts);
    const running=db.query(`SELECT j.account_key,j.mode,${jobScope} AS scope
      FROM jobs j WHERE j.state='running'`).all();
    for(const row of running)busy.set(row.account_key,row.mode);
    const busyScopes=new Set(running.map(row=>row.scope));
    for(const key of activeAccounts.keys())busyScopes.add(accountScope(db,key));
    const html=[...busy.values()].filter(mode=>mode==='html').length;
    const qualityReady=settings.singleAccount || busy.size-html<settings.detectionConcurrency;
    const htmlReady=settings.singleAccount || html<settings.htmlConcurrency;
    if(!qualityReady && !htmlReady)return null;
    const open=inAccountHours(settings,now);
    const job=db.query(`SELECT j.* FROM jobs j WHERE j.state='queued' AND due_at<=?
      AND ((mode='quality' AND ? AND (? OR j.source IN ('manual','batch'))) OR (mode='html' AND ?)) AND account_key NOT IN (SELECT value FROM json_each(?))
      AND (NOT ? OR ${jobScope} NOT IN (SELECT value FROM json_each(?)))
      AND ${jobWindow}
      ORDER BY CASE WHEN source IN ('manual','batch') THEN 0 WHEN source='event' THEN 1 ELSE 2 END,due_at,rowid LIMIT 1`)
      .get(now,Number(qualityReady),Number(!state.paused),Number(htmlReady),JSON.stringify([...busy.keys()]),
        Number(settings.singleAccount),JSON.stringify([...busyScopes]),+open,now);
    if (!job) return null;
    db.query("UPDATE jobs SET state='running',worker_epoch=?,lease_until=? WHERE job_id=?").run(epoch,now+180000,job.job_id);
    return {...job,state:'running',worker_epoch:epoch};
  });
}

export function isCurrent(db, job, now=Date.now(), ignoreHours=false) {
  const state=appState(db);
  const account=getAccount(db,job.account_key);
  const rule=getRule(db,job.account_key);
  const manual=job.source==='manual' || job.source==='batch';
  const settings=getSettings(db);
  const reserveCheck=settings.singleAccount && account?.host_reserve && account.manual==='auto' && account.quality==='healthy' &&
    !account.import_pending && job.source==='scheduled' && job.dedupe_key.startsWith('single:quota:');
  return (!state.paused || job.mode==='html' || manual) && state.worker_epoch===job.worker_epoch && state.policy_rev===job.policy_rev && !!account?.present
    && detectionAllowed(account,ignoreHours?{...settings,accountHoursEnabled:false}:settings,now,manual || reserveCheck)
    && account.intent_rev===job.intent_rev && (rule?.rule_rev ?? null)===job.rule_rev && (job.source==='manual' || !!rule?.selected)
    && db.query('SELECT state FROM jobs WHERE job_id=?').get(job.job_id)?.state==='running';
}

export function reserveAttempt(db, job, item, now) {
  return withWrite(db, () => isCurrent(db,job,now) && db.query('INSERT OR IGNORE INTO attempts(job_id,item,reserved_at) VALUES (?,?,?)').run(job.job_id,item,now).changes===1);
}
