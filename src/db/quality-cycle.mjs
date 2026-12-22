export const cycleSettings=['restEnabled','restMinutes','secondRestMinutes','thirdRestMinutes','lastRestMinutes','unknownRetryMinutes','qualityMinutes','observationMinutes','observationFailureBuckets'];

export function observeCycle(db,key,plan,result,finished,original){
  const active=db.query('SELECT * FROM quality_observations WHERE account_key=?').get(key);
  const required=['probe','candy','fingerprint'].filter(item=>plan[item]);
  const complete=result.category==='pass' && required.length && required.every(item=>result.evidence.some(sample=>sample.item===item && sample.outcome==='pass'));
  if(complete && active){
    db.query('DELETE FROM quality_observations WHERE account_key=?').run(key);
    return null;
  }
  const failed=result.category==='fail';
  if(!active && !failed)return null;
  if(!active && original.quality==='degraded')return null;
  const started=active?.started_at??finished;
  const width=active?.bucket_ms??plan.qualityMinutes*60000;
  const bucket=Math.max(0,Math.floor((finished-started)/width));
  const buckets=active?.bucket_state?JSON.parse(active.bucket_state):{through:active?.last_bucket??0,seen:[]};
  const added=failed && bucket>buckets.through && !buckets.seen.includes(bucket);
  if(added)buckets.seen.push(bucket);
  const failures=active ? active.failures+Number(added):1;
  if(failed && failures>=plan.observationFailureBuckets){
    db.query('DELETE FROM quality_observations WHERE account_key=?').run(key);
    return null;
  }
  const deadline=finished+plan.observationMinutes*60000;
  const due=active?.next_at>finished?Math.min(active.next_at,deadline):deadline;
  if(failed && original.import_ready_at>finished){
    db.query('UPDATE accounts SET import_ready_at=NULL WHERE account_key=?').run(key);
  }
  db.query(`INSERT INTO quality_observations(account_key,started_at,bucket_ms,last_bucket,failures,next_at,bucket_state)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(account_key) DO UPDATE SET
    last_bucket=excluded.last_bucket,failures=excluded.failures,next_at=excluded.next_at,bucket_state=excluded.bucket_state`)
    .run(key,started,width,Math.max(active?.last_bucket??0,failed?bucket:0),failures,due,JSON.stringify(buckets));
  result.afterQuality=original.quality;
  result.holdsToRelease=[];
  const partial=result.category==='pass';
  if(partial)for(const sample of result.evidence)sample.partial=true;
  return {passed:false,partial,rest:original.rest_until,due,observing:true,first:!active};
}

export function restSteps(settings){
  const steps=[settings.restMinutes,settings.secondRestMinutes,settings.thirdRestMinutes,settings.lastRestMinutes];
  for(let index=1;index<steps.length;index++)steps[index]=Math.max(steps[index],steps[index-1]);
  return steps;
}

export function failureDelay(settings,failures){
  return (settings.restEnabled?restSteps(settings)[Math.min(failures,4)-1]:settings.qualityMinutes)*60000;
}

export function readCycle(db,key){
  return db.query('SELECT * FROM quality_cycles WHERE account_key=?').get(key);
}

function nextDue(settings,phase,finished,rest){
  const minutes=phase==='retry'?settings.unknownRetryMinutes:settings.qualityMinutes;
  if(phase==='degraded' && rest!==null)return rest;
  return Math.max(rest??0,finished+minutes*60000);
}

export function updateCycle(db,job,plan,result,finished,original){
  const key=job.account_key;
  const prior=readCycle(db,key);
  const required=['probe','candy','fingerprint'].filter(item=>plan[item]);
  const complete=required.length>0 && required.every(item=>result.evidence.some(sample=>sample.item===item && sample.outcome==='pass'));
  const partial=result.category==='pass' && !complete;
  const passed=result.category==='pass' && complete;
  const failed=result.category==='fail';
  const manual=['manual','batch'].includes(job.source);
  const importWaiting=!!original.import_pending || (original.import_ready_at??0)>finished;
  const earlyPartial=partial && manual && importWaiting && !prior?.failures && !prior?.blocker;
  let failures=prior?.failures??(original.quality==='degraded'?1:0);
  let rest=plan.restEnabled?original.rest_until:null;
  let restStarted=prior?.rest_started_at??null;
  let phase=prior?.phase??(failures?'degraded':'pending');
  let blocker=null;
  let anchor=finished;
  if(partial){
    result.afterQuality=original.quality;
    result.holdsToRelease=[];
    for(const sample of result.evidence)sample.partial=true;
    if((original.import_pending && !earlyPartial) || !manual || prior?.blocker)return {passed:false,rest,partial:true};
    if(failures){
      restStarted=finished;
      rest=plan.restEnabled?finished+failureDelay(plan,failures):null;
    }
  }else if(passed){
    failures=0;rest=null;restStarted=null;phase='healthy';
  }else if(failed){
    failures++;phase='degraded';restStarted=finished;
    rest=plan.restEnabled?finished+failureDelay(plan,failures):null;
  }else{
    if(failures)result.afterQuality='degraded';
    if(result.skipReason==='login_required')blocker='login';
    else if(result.category==='limit' || result.skipReason==='known_429')blocker='limit';
    else if(['quota5h_full','quota_week_full','quota_month_full'].includes(result.skipReason))blocker='quota';
    if(blocker)anchor=prior?.finished_at??finished;
    else phase='retry';
  }
  db.query(`INSERT INTO quality_cycles(account_key,failures,phase,finished_at,blocker,rest_started_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(account_key) DO UPDATE SET failures=excluded.failures,phase=excluded.phase,
    finished_at=excluded.finished_at,blocker=excluded.blocker,rest_started_at=excluded.rest_started_at`).run(key,failures,phase,anchor,blocker,restStarted);
  if((earlyPartial || passed || failed) && original.import_ready_at!=null){
    db.query('UPDATE accounts SET import_ready_at=NULL WHERE account_key=?').run(key);
  }
  const importFloor=passed || failed || earlyPartial?0:original.import_ready_at??0;
  const due=blocker?null:Math.max(importFloor,nextDue(plan,phase,anchor,rest));
  if(job.rule_id && plan.enabled && plan.autoEnabled && required.length){
    if(partial){
      db.query(`UPDATE jobs SET state='cancelled',finished_at=? WHERE account_key=? AND mode='quality' AND state='queued'
        AND source='scheduled' AND coalesce(json_extract(options_json,'$.channel'),'direct')='direct'`).run(finished,key);
    }
    db.query('UPDATE rules SET next_quality=? WHERE rule_id=? AND selected=1').run(due,job.rule_id);
  }
  if(passed){
    db.query("DELETE FROM resting_events WHERE account_key=? AND channel='direct'").run(key);
    db.query(`UPDATE jobs SET state='cancelled',finished_at=? WHERE account_key=? AND mode='quality' AND state='queued'
      AND source IN ('scheduled','event') AND coalesce(json_extract(options_json,'$.channel'),'direct')='direct'`).run(finished,key);
  }
  return {passed,rest,due,partial};
}

export function recalculateCycles(db,settings,now,{restart=false}={}){
  if(restart){
    db.exec(`UPDATE accounts SET import_pending=0,import_ready_at=NULL
      WHERE import_pending=1 AND quality='degraded' AND EXISTS(
        SELECT 1 FROM jobs j JOIN attempts a USING(job_id)
        WHERE j.account_key=accounts.account_key AND j.state='done' AND j.mode='quality'
          AND j.source IN ('manual','batch') AND a.result IN ('pass','fail')
          AND coalesce(json_extract(j.options_json,'$.channel'),'direct')='direct')`);
    db.exec(`INSERT INTO quality_cycles(account_key,failures,phase,finished_at)
      SELECT a.account_key,0,'pending',max(j.finished_at)
      FROM accounts a JOIN jobs j USING(account_key) JOIN attempts attempt USING(job_id)
      WHERE a.quality='pending' AND a.import_ready_at>j.finished_at
        AND j.state='done' AND j.mode='quality' AND j.source IN ('manual','batch') AND attempt.result='pass'
        AND json_array_length(j.options_json,'$.items')=1 AND coalesce(json_extract(j.options_json,'$.channel'),'direct')='direct'
        AND NOT EXISTS(SELECT 1 FROM quality_cycles c WHERE c.account_key=a.account_key)
        AND NOT EXISTS(SELECT 1 FROM quality_observations o WHERE o.account_key=a.account_key)
      GROUP BY a.account_key`);
    db.exec(`UPDATE accounts SET import_ready_at=NULL WHERE import_ready_at IS NOT NULL AND EXISTS(
      SELECT 1 FROM quality_cycles c WHERE c.account_key=accounts.account_key AND c.phase='pending' AND c.blocker IS NULL
        AND c.finished_at<accounts.import_ready_at)`);
  }
  const rows=db.query(`SELECT c.*,a.rest_until,a.import_ready_at,a.import_pending,a.quality,r.next_quality,coalesce(c.rest_started_at,checks.failed_at) AS rest_since FROM quality_cycles c
    JOIN accounts a USING(account_key) JOIN rules r USING(account_key)
    LEFT JOIN recovery_checks checks USING(account_key) WHERE r.selected=1`).all();
  for(const row of rows){
    const staleImport=row.import_ready_at>now && !row.import_pending && row.quality==='healthy' && row.phase==='healthy' && !row.failures;
    if(staleImport){
      db.query('UPDATE accounts SET import_ready_at=NULL WHERE account_key=?').run(row.account_key);
      row.import_ready_at=null;
    }
    const rest=settings.restEnabled && row.failures && row.rest_since!==null?row.rest_since+failureDelay(settings,row.failures):null;
    if(rest!==row.rest_until){
      db.query(`UPDATE accounts SET rest_until=?,limit_check_at=CASE WHEN limit_check_at=? THEN ? ELSE limit_check_at END
        WHERE account_key=?`).run(rest,row.rest_until,rest??now,row.account_key);
    }
    if(row.next_quality===null)continue;
    let due=row.blocker?null:nextDue(settings,row.phase,row.finished_at,rest);
    if(restart && due!==null && due<=now && row.phase==='healthy')due=staleImport?now:now+settings.qualityMinutes*60000;
    if(due!==null)due=Math.max(row.import_ready_at??0,due);
    db.query('UPDATE rules SET next_quality=? WHERE account_key=?').run(due,row.account_key);
  }
}
