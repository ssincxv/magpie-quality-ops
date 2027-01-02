import { defaults, defaultRepository, validateSettings, suggestedModel, tierKey } from '../domain/settings.mjs';
import { withWrite } from './open.mjs';
import { accountPlan,qualityAccountKeys,rememberSubscription } from './groups.mjs';
import { inAccountHours,nextOpening } from '../domain/account-schedule.mjs';
import {cycleSettings,recalculateCycles,restSteps} from './quality-cycle.mjs';

export const appState = db => db.query('SELECT * FROM app_state WHERE singleton=1').get();
export const getSettings = db => {
  const stored=JSON.parse(appState(db).settings_json);
  for(const key of Object.keys(stored))if(!Object.hasOwn(defaults,key))delete stored[key];
  const settings={...defaults,...stored,repository:defaultRepository};
  const [,second,third,last]=restSteps(settings);
  return {...settings,secondRestMinutes:second,thirdRestMinutes:third,lastRestMinutes:last};
};
export const getAccount = (db,key) => db.query('SELECT * FROM accounts WHERE account_key=?').get(key);
export const getRule = (db,key) => db.query('SELECT * FROM rules WHERE account_key=?').get(key);

export function syncAccounts(db, rows, instance, protectedRouting = new Set(), now=null, changedPlans=null) {
  return withWrite(db, () => {
    const settings=now===null?null:getSettings(db);
    const closed=settings && !inAccountHours(settings,now);
    const importReadyAt=settings && (appState(db).catalog_seen || db.query('SELECT 1 FROM accounts LIMIT 1').get())?now+settings.importCooldownMinutes*60000:null;
    if(now!==null)db.exec('UPDATE app_state SET catalog_seen=1 WHERE catalog_seen=0');
    const enabled=rows.filter(row=>row.provider==='codex' && row.observedOn);
    const fallback=enabled.length===1 ? db.query(`SELECT account_key FROM accounts WHERE account_key=?
      AND host_instance=? AND provider='codex' AND present=1 AND observed_on=0
      AND NOT EXISTS(SELECT 1 FROM route_actions action WHERE action.account_key=accounts.account_key
        AND action.desired_on=1 AND action.status='uncertain')
      AND NOT EXISTS(
        SELECT 1 FROM accounts WHERE host_instance=? AND provider='codex' AND present=1 AND observed_on IS NOT 0)`)
      .get(enabled[0].accountKey,instance,instance)?.account_key:null;
    const remaining=new Map();
    for(const account of db.query(`SELECT a.account_key,a.kind,a.label,a.observed_on,a.host_reserve,a.manual,
      a.import_ready_at,a.import_pending,g.account_key AS linked,g.plan,s.tier
      FROM accounts a LEFT JOIN gateway_refs g USING(account_key) LEFT JOIN subscriptions s USING(account_key) WHERE a.host_instance=? AND a.present=1`).iterate(instance)){
      remaining.set(account.account_key,account);
    }
    const externalChange=db.query(`UPDATE accounts SET intent_rev=intent_rev+1,owner=?,manual=?,override_risk_rev=NULL,
      schedule_suspended=0,schedule_override=?,override_until=?,quota_check_at=NULL
      WHERE account_key=? AND observed_on IS NOT NULL AND observed_on<>? AND NOT EXISTS
      (SELECT 1 FROM route_actions WHERE account_key=accounts.account_key AND status IN ('prepared','sent','uncertain'))`);
    const save = db.query(`INSERT INTO accounts(account_key,host_instance,provider,host_id,kind,label,observed_on,owner,import_ready_at,import_pending)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_key) DO UPDATE SET present=1,label=excluded.label,kind=excluded.kind,observed_on=excluded.observed_on,
      import_ready_at=CASE WHEN excluded.kind='oauth' THEN accounts.import_ready_at END,
      import_pending=CASE WHEN excluded.kind='oauth' THEN accounts.import_pending ELSE 0 END`);
    const syncRef=db.query(`INSERT INTO gateway_refs(account_key,plan) VALUES (?,?)
      ON CONFLICT(account_key) DO UPDATE SET plan=excluded.plan,ref=NULL WHERE gateway_refs.plan IS NOT excluded.plan`);
    const lookup=db.query('SELECT observed_on,host_reserve,manual FROM accounts WHERE account_key=?');
    const hasHold=db.query('SELECT 1 FROM holds WHERE account_key=?');
    const result=rows.map(row=>{
      const prior=remaining.get(row.accountKey);
      if(prior)remaining.delete(row.accountKey);
      const current=prior??lookup.get(row.accountKey);
      const known=protectedRouting.has(row.accountKey)?current:null;
      const reserve=row.kind==='oauth' && (known ? !!known.host_reserve : row.observedOn && (current?.host_reserve===1 || row.accountKey===fallback));
      const observedOn=known?.observed_on!=null ? !!known.observed_on : row.observedOn && !reserve;
      if(!known && !reserve && current?.manual==='manual_off' && observedOn && current.observed_on===0){
        db.query('UPDATE accounts SET quota_check_at=NULL WHERE account_key=?').run(row.accountKey);
      }else if(!known && !reserve && current?.observed_on!=null && current.observed_on!==Number(observedOn)){
        const manual=!observedOn ? 'manual_off':'auto';
        const override=closed && manual==='auto' && !hasHold.get(row.accountKey);
        externalChange.run(observedOn ? 'none':'external',manual,Number(override),override?nextOpening(settings,now):null,row.accountKey,Number(observedOn));
      }
      const readyAt=row.provider==='codex' && row.kind==='oauth'?importReadyAt:null;
      if(!prior || prior.label!==row.label || prior.kind!==row.kind || prior.observed_on!==Number(observedOn) ||
        row.kind!=='oauth' && (prior.import_ready_at!==null || prior.import_pending)){
        save.run(row.accountKey,instance,row.provider,row.hostId,row.kind,row.label,Number(observedOn),observedOn ? 'none':'external',readyAt,Number(readyAt!==null));
      }
      if(row.kind==='oauth' && (prior?.linked==null || prior.plan!==(row.plan??null)))syncRef.run(row.accountKey,row.plan??null);
      if(row.kind==='oauth' && (prior?.plan!==(row.plan??null) || !prior?.tier && row.plan)){
        if(prior?.tier && row.plan && prior.tier!==tierKey(row.plan))changedPlans?.set(row.accountKey,row);
        rememberSubscription(db,row.accountKey,row.plan,false,now);
      }
      if(!!current?.host_reserve!==reserve)db.query('UPDATE accounts SET host_reserve=? WHERE account_key=?').run(Number(reserve),row.accountKey);
      return observedOn===row.observedOn?row:{...row,observedOn};
    });
    const hide=db.query('UPDATE accounts SET present=0 WHERE account_key=?');
    for(const key of remaining.keys())hide.run(key);
    return result;
  });
}

function checkRevision(db, revision) {
  if (appState(db).config_rev !== revision) throw Error('revision_conflict');
}

function resizeActiveRests(db, beforeMinutes, minutes, now) {
  const active=db.query(`SELECT a.account_key,a.rest_until,c.failed_at FROM accounts a
    LEFT JOIN recovery_checks c USING(account_key) WHERE a.rest_until>? AND NOT EXISTS
      (SELECT 1 FROM quality_cycles qc WHERE qc.account_key=a.account_key)`).all(now);
  for(const {account_key,rest_until,failed_at} of active){
    const start=failed_at??rest_until-beforeMinutes*60000;
    const until=start+minutes*60000;
    db.query(`UPDATE accounts SET rest_until=?,limit_check_at=CASE WHEN limit_check_at=? THEN ? ELSE limit_check_at END
      WHERE account_key=?`).run(until,rest_until,until,account_key);
    db.query('UPDATE rules SET next_quality=? WHERE account_key=? AND next_quality=?').run(until,account_key,rest_until);
  }
}

export function syncProviderRules(db, catalog, now) {
  const retired=new Set(db.query('SELECT account_key FROM retired_provider_rules').all().map(row=>row.account_key));
  const keys=catalog.filter(account=>account.provider==='codex' && account.kind==='oauth' && !retired.has(account.accountKey)).map(account=>account.accountKey);
  const selected=new Set(db.query('SELECT account_key FROM rules WHERE selected=1').all().map(row=>row.account_key));
  if(keys.length!==selected.size || keys.some(key=>!selected.has(key))) {
    selectAccounts(db,appState(db).config_rev,keys,catalog,now);
  }
}

export function clearImportCooldown(db,now){
  db.query(`UPDATE rules SET
    next_quality=CASE WHEN next_quality> ? THEN ? ELSE next_quality END,
    next_html=CASE WHEN next_html> ? AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.account_key=rules.account_key
      AND j.mode='html' AND j.state IN ('queued','running','done')) THEN ? ELSE next_html END
    WHERE account_key IN (SELECT account_key FROM accounts WHERE import_ready_at>?)`).run(now,now,now,now,now);
  db.query('UPDATE accounts SET import_ready_at=? WHERE import_ready_at>?').run(now,now);
}

export function saveSettings(db, revision, patch, now=Date.now()) {
  validateSettings(patch);
  return withWrite(db, () => {
    checkRevision(db, revision);
    const before = getSettings(db);
    const settings = {...before,...patch};
    const [,second,third,last]=restSteps(settings);
    Object.assign(settings,{secondRestMinutes:second,thirdRestMinutes:third,lastRestMinutes:last});
    const changed = Object.keys(patch).filter(field => JSON.stringify(before[field]) !== JSON.stringify(settings[field]));
    if (!changed.length) return {settings,configRev:revision};
    const methodsChanged=changed.includes('probe') || changed.includes('candy') || changed.includes('fingerprint');
    const policy = changed.some(field => ![...cycleSettings,'htmlPrompt','htmlAuto','warmFive','warmWeek','monitorEnabled','monitorSeconds','cialloSeconds','enabled','ungroupedEnabled','probe','candy','fingerprint','imageDays','imageLimit','htmlMinutes','customModels','detectionConcurrency','htmlConcurrency','singleOrder','singleQueue','minimumRestMinutes','language','fontFamily','tokenUnit','timeZone','importCooldownMinutes','accountHoursEnabled','accountHoursStart','accountHoursEnd'].includes(field));
    const routing=changed.some(field=>!['htmlPrompt','htmlAuto','warmFive','warmWeek','language','fontFamily','tokenUnit'].includes(field));
    db.query('UPDATE app_state SET settings_json=?,config_rev=config_rev+1,policy_rev=policy_rev+?,routing_rev=routing_rev+? WHERE singleton=1')
      .run(JSON.stringify(settings),Number(policy),Number(routing));
    if (policy) db.exec('UPDATE rules SET count401=0,credential_epoch=NULL,revoked_epoch=NULL WHERE selected=1');
    if(changed.includes('monitorEnabled') && settings.monitorEnabled){
      db.query(`UPDATE jobs SET state='cancelled',finished_at=? WHERE state='queued' AND source='scheduled' AND mode='quality'
        AND (dedupe_key LIKE 'scheduled:%' OR dedupe_key LIKE 'single:%') AND account_key IN (
          SELECT account_key FROM accounts JOIN quality_cycles USING(account_key)
          WHERE observed_on=1 AND import_pending=0 AND phase='healthy'
          AND account_key NOT IN (SELECT account_key FROM quality_observations))`).run(now);
    }
    if(changed.includes('restMinutes'))resizeActiveRests(db,before.restMinutes,settings.restMinutes,now);
    if (changed.includes('newRule401')) db.query('UPDATE rules SET max401=?,rule_rev=rule_rev+1 WHERE selected=1').run(settings.newRule401);
    if (changed.includes('enabled')) {
      db.query('UPDATE app_state SET paused=? WHERE singleton=1').run(Number(!settings.enabled));
      db.query("UPDATE jobs SET state='cancelled',finished_at=?,lease_until=NULL WHERE mode='quality' AND state IN ('queued','running')").run(now);
      db.exec(`UPDATE route_actions SET status='cancelled' WHERE origin='auto' AND status='queued'
        AND NOT (desired_on=0 AND job_id IS NOT NULL AND EXISTS(
          SELECT 1 FROM jobs JOIN attempts USING(job_id) WHERE jobs.job_id=route_actions.job_id
          AND jobs.source IN ('manual','batch') AND jobs.mode='quality' AND attempts.result='fail'));
        UPDATE history SET action_status='cancelled' WHERE action_status='queued' AND run_id IN
          (SELECT job_id FROM route_actions WHERE status='cancelled')`);
      if(!settings.enabled)db.exec('DELETE FROM resting_events');
    }
    if(changed.includes('singleAccount')){
      db.exec(`DELETE FROM single_scope_state;
        UPDATE jobs SET state='cancelled' WHERE state IN ('queued','running');
        UPDATE route_actions SET status='cancelled' WHERE status='queued' AND origin='auto';
        UPDATE accounts SET quota_check_at=NULL WHERE account_key IN (SELECT account_key FROM single_scope_parked);`);
      if(settings.singleAccount)db.exec('DELETE FROM single_scope_parked');
    }
    const resetQuality=changed.some(field=>['enabled','singleAccount','qualityMinutes','planProfiles'].includes(field));
    if(methodsChanged){
      db.exec(`UPDATE rules SET rule_rev=rule_rev+1,count401=0,revoked_epoch=NULL WHERE selected=1 AND account_key NOT IN (SELECT account_key FROM group_members);
        UPDATE jobs SET state='cancelled' WHERE state='queued' AND mode='quality' AND account_key NOT IN (SELECT account_key FROM group_members)`);
    }
    const scopeChanged=changed.includes('ungroupedEnabled');
    if(scopeChanged && !settings.ungroupedEnabled){
      db.query(`UPDATE jobs SET state='cancelled',finished_at=?,lease_until=NULL WHERE state IN ('queued','running') AND source IN ('scheduled','event') AND account_key NOT IN (SELECT account_key FROM group_members)`).run(now);
      db.exec('DELETE FROM resting_events WHERE account_key NOT IN (SELECT account_key FROM group_members)');
    }
    if(resetQuality || methodsChanged || scopeChanged){
      const keys=settings.enabled?qualityAccountKeys(db,settings):new Set();
      db.query(`UPDATE rules SET next_quality=CASE WHEN account_key IN (SELECT value FROM json_each(?)) THEN ? ELSE NULL END
        WHERE selected=1 AND (? OR account_key NOT IN (SELECT account_key FROM group_members))`).run(JSON.stringify([...keys]),now+settings.qualityMinutes*60000,+resetQuality);
    }
    if(changed.includes('htmlAuto') && !settings.htmlAuto || changed.includes('htmlPrompt')){
      db.query("UPDATE jobs SET state='cancelled',finished_at=?,lease_until=NULL WHERE mode='html' AND state IN ('queued','running') AND (source='scheduled' OR ?)").run(now,+changed.includes('htmlPrompt'));
    }
    const resetHtml=changed.includes('htmlMinutes') || changed.includes('htmlAuto');
    if (resetHtml || scopeChanged) {
      db.query(`UPDATE rules SET next_html=CASE WHEN coalesce((SELECT g.enabled FROM group_members m JOIN monitor_groups g ON g.id=m.group_id WHERE m.account_key=rules.account_key),?) THEN ? ELSE NULL END
        WHERE selected=1 AND (? OR account_key NOT IN (SELECT account_key FROM group_members))`).run(+settings.ungroupedEnabled,settings.htmlAuto ? now+settings.htmlMinutes*60000 : null,+resetHtml);
    }
    const clearCooldown=changed.includes('importCooldownMinutes') && settings.importCooldownMinutes===0;
    if(clearCooldown)clearImportCooldown(db,now);
    if(changed.includes('observationMinutes')){
      db.query('UPDATE quality_observations SET next_at=min(next_at-?,?)+?').run(before.observationMinutes*60000,now,settings.observationMinutes*60000);
    }
    if(resetQuality || methodsChanged || resetHtml || scopeChanged)restoreImportDue(db);
    if(clearCooldown || resetQuality || methodsChanged || scopeChanged || changed.some(field=>cycleSettings.includes(field)))recalculateCycles(db,settings,now);
    if(changed.includes('singleAccount') && !settings.singleAccount && settings.enabled)restoreSingleParked(db,settings,now);
    return {settings,configRev:revision+1};
  });
}

function restoreSingleParked(db,settings,now){
  const parked=db.query(`SELECT a.*,r.rule_id,c.phase AS quality_phase,c.finished_at AS quality_finished_at FROM single_scope_parked p JOIN accounts a USING(account_key)
    JOIN rules r USING(account_key) LEFT JOIN quality_cycles c USING(account_key) WHERE a.present=1 AND a.kind='oauth' AND a.provider='codex' AND r.selected=1
      AND a.host_reserve=0 AND a.observed_on=0 AND a.quality='healthy' AND a.import_pending=0
      AND a.manual!='manual_off' AND a.owner='plugin'
      AND NOT EXISTS(SELECT 1 FROM holds h WHERE h.account_key=a.account_key)
      AND NOT EXISTS(SELECT 1 FROM route_actions x WHERE x.account_key=a.account_key
        AND x.status IN ('queued','prepared','sent','uncertain'))`).all();
  const epoch=appState(db).worker_epoch;
  for(const row of parked){
    if(row.quality_phase!=='healthy' || row.quality_finished_at==null)continue;
    const plan=accountPlan(db,row.account_key,settings);
    if(!plan.autoEnabled || !(plan.probe||plan.candy||plan.fingerprint))continue;
    if(!inAccountHours(plan,now) && !row.schedule_override)continue;
    db.query(`INSERT INTO route_actions(action_id,account_key,rule_id,origin,desired_on,intent_rev,worker_epoch,status,created_at,schedule_action)
      VALUES(?,?,?,'auto',1,?,?,'queued',?,0)`).run(crypto.randomUUID(),row.account_key,row.rule_id,row.intent_rev,epoch,now);
  }
}

export function selectAccounts(db, revision, keys, catalog, now=Date.now()) {
  if (!Array.isArray(keys)) throw Error('invalid_selection');
  const selected = new Set(keys);
  const missing=new Set(selected);
  for(const row of catalog)missing.delete(row.accountKey);
  if(missing.size)throw Error('invalid_selection');
  return withWrite(db, () => {
    checkRevision(db,revision);
    const settings=getSettings(db);
    const old=new Map();
    for(const row of db.query('SELECT account_key,selected FROM rules').iterate())old.set(row.account_key,row.selected);
    const disable=db.query('UPDATE rules SET selected=0,rule_rev=rule_rev+1,count401=0,revoked_epoch=NULL,next_quality=NULL,next_html=NULL WHERE account_key=?');
    for(const [key,active] of old)if(active && !selected.has(key))disable.run(key);
    for (const key of selected) {
      if (old.get(key)) continue;
      const plan=accountPlan(db,key,settings);
      const ready=old.has(key)?null:getAccount(db,key)?.import_ready_at;
      const quality = settings.enabled && plan.autoEnabled && (plan.probe || plan.candy || plan.fingerprint) ? ready??now+plan.qualityMinutes*60000 : null;
      const html = plan.autoEnabled && plan.htmlAuto ? ready??now+plan.htmlMinutes*60000 : null;
      db.query(`INSERT INTO rules(rule_id,account_key,max401,next_quality,next_html) VALUES (?,?,?,?,?) ON CONFLICT(account_key) DO UPDATE SET
        selected=1,rule_rev=rule_rev+1,count401=0,revoked_epoch=NULL,next_quality=excluded.next_quality,next_html=excluded.next_html`).run(crypto.randomUUID(),key,settings.newRule401,quality,html);
    }
    if(!settings.model && selected.size)Object.assign(settings,suggestedModel(catalog.filter(row=>selected.has(row.accountKey))));
    db.query('UPDATE app_state SET config_rev=config_rev+1,routing_rev=routing_rev+1,settings_json=? WHERE singleton=1').run(JSON.stringify(settings));
    return {selectedKeys:[...selected],configRev:revision+1,settings};
  });
}

export function restoreImportDue(db){
  for(const [mode,column] of [['quality','next_quality'],['html','next_html']]){
    db.query(`UPDATE rules SET ${column}=(SELECT import_ready_at FROM accounts WHERE accounts.account_key=rules.account_key)
      WHERE ${column} IS NOT NULL AND account_key IN (SELECT account_key FROM accounts WHERE import_ready_at IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.account_key=rules.account_key AND j.mode=? AND j.state IN ('queued','running','done'))`)
      .run(mode);
  }
}
