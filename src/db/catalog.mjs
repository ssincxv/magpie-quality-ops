import { defaults, defaultRepository, validateSettings, suggestedModel } from '../domain/settings.mjs';
import { withWrite } from './open.mjs';
import { accountPlan,qualityAccountKeys } from './groups.mjs';
import { inAccountHours } from '../domain/account-schedule.mjs';
import {cycleSettings,recalculateCycles,restSteps} from './quality-cycle.mjs';

export const appState = db => db.query('SELECT * FROM app_state WHERE singleton=1').get();
export const getSettings = db => {
  const stored=JSON.parse(appState(db).settings_json);
  const settings={...defaults,...stored,repository:stored.repository||defaultRepository};
  const [,second,third,last]=restSteps(settings);
  return {...settings,secondRestMinutes:second,thirdRestMinutes:third,lastRestMinutes:last};
};
export const getAccount = (db,key) => db.query('SELECT * FROM accounts WHERE account_key=?').get(key);
export const getRule = (db,key) => db.query('SELECT * FROM rules WHERE account_key=?').get(key);

export function syncAccounts(db, rows, instance, protectedRouting = new Set(), now=null) {
  return withWrite(db, () => {
    const settings=now===null?null:getSettings(db);
    const closed=settings && !inAccountHours(settings,now);
    const importReadyAt=settings && (appState(db).catalog_seen || db.query('SELECT 1 FROM accounts LIMIT 1').get())?now+settings.importCooldownMinutes*60000:null;
    if(now!==null)db.exec('UPDATE app_state SET catalog_seen=1 WHERE catalog_seen=0');
    const previous=db.query(`SELECT count(*) AS total,sum(observed_on=0) AS disabled FROM accounts
      WHERE host_instance=? AND provider='codex' AND present=1`).get(instance);
    const enabled=rows.filter(row=>row.provider==='codex' && row.observedOn);
    const fallback=previous.total>0 && previous.disabled===previous.total && enabled.length===1 ? enabled[0].accountKey:null;
    db.query('UPDATE accounts SET present=0 WHERE host_instance=?').run(instance);
    const externalChange=db.query(`UPDATE accounts SET intent_rev=intent_rev+1,owner=?,manual=?,override_risk_rev=NULL,
      schedule_suspended=0,schedule_override=?
      WHERE account_key=? AND observed_on IS NOT NULL AND observed_on<>? AND NOT EXISTS
      (SELECT 1 FROM route_actions WHERE account_key=accounts.account_key AND status IN ('prepared','sent','uncertain'))`);
    const save = db.query(`INSERT INTO accounts(account_key,host_instance,provider,host_id,kind,label,observed_on,owner,import_ready_at,import_pending)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_key) DO UPDATE SET present=1,label=excluded.label,kind=excluded.kind,observed_on=excluded.observed_on`);
    return rows.map(row=>{
      const current=getAccount(db,row.accountKey);
      const held=!!db.query('SELECT 1 FROM holds WHERE account_key=?').get(row.accountKey);
      const preserveDisabled=!!current && current.observed_on===0 &&
        (current.manual==='manual_off' || held);
      const known=protectedRouting.has(row.accountKey)?current:null;
      const reserve=known ? !!known.host_reserve : row.observedOn && (current?.host_reserve===1 || row.accountKey===fallback);
      const observedOn=known?.observed_on!=null ? !!known.observed_on : row.observedOn && !reserve && !preserveDisabled;
      if(!known && !reserve && !preserveDisabled)externalChange.run(observedOn ? 'none':'external',observedOn ? held ? 'manual_on':'auto':'manual_off',Number(closed && observedOn),row.accountKey,Number(observedOn));
      save.run(row.accountKey,instance,row.provider,row.hostId,row.kind,row.label,Number(observedOn),observedOn ? 'none':'external',importReadyAt,Number(importReadyAt!==null && row.provider==='codex'));
      if(!!current?.host_reserve!==reserve)db.query('UPDATE accounts SET host_reserve=? WHERE account_key=?').run(Number(reserve),row.accountKey);
      return observedOn===row.observedOn?row:{...row,observedOn};
    });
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
  const keys=catalog.filter(account=>account.provider==='codex' && !retired.has(account.accountKey)).map(account=>account.accountKey);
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
  if(patch.repository==='')patch={...patch,repository:defaultRepository};
  return withWrite(db, () => {
    checkRevision(db, revision);
    const before = getSettings(db);
    const settings = {...before,...patch};
    const [,second,third,last]=restSteps(settings);
    Object.assign(settings,{secondRestMinutes:second,thirdRestMinutes:third,lastRestMinutes:last});
    const changed = Object.keys(patch).filter(field => JSON.stringify(before[field]) !== JSON.stringify(settings[field]));
    if (!changed.length) return {settings,configRev:revision};
    const methodsChanged=changed.includes('probe') || changed.includes('candy') || changed.includes('fingerprint');
    const policy = changed.some(field => ![...cycleSettings,'enabled','ungroupedEnabled','probe','candy','fingerprint','imageDays','imageLimit','htmlMinutes','customModels','repository','detectionConcurrency','htmlConcurrency','recoveryMinutes','minimumRestMinutes','language','timeZone','importCooldownMinutes','accountHoursEnabled','accountHoursStart','accountHoursEnd'].includes(field));
    db.query('UPDATE app_state SET settings_json=?,config_rev=config_rev+1,policy_rev=policy_rev+? WHERE singleton=1').run(JSON.stringify(settings),Number(policy));
    if (policy) db.exec('UPDATE rules SET count401=0,credential_epoch=NULL,revoked_epoch=NULL WHERE selected=1');
    if(changed.includes('restMinutes'))resizeActiveRests(db,before.restMinutes,settings.restMinutes,now);
    if (changed.includes('newRule401')) db.query('UPDATE rules SET max401=?,rule_rev=rule_rev+1 WHERE selected=1').run(settings.newRule401);
    if (changed.includes('enabled')) {
      db.query('UPDATE app_state SET paused=? WHERE singleton=1').run(Number(!settings.enabled));
      db.query("UPDATE jobs SET state='cancelled',finished_at=?,lease_until=NULL WHERE mode='quality' AND state IN ('queued','running')").run(now);
      db.exec("UPDATE route_actions SET status='cancelled' WHERE origin='auto' AND status='queued'");
      if(!settings.enabled)db.exec('DELETE FROM resting_events');
    }
    if (changed.includes('dynamicWindow')) db.exec("UPDATE jobs SET state='cancelled' WHERE mode='quality' AND source IN ('scheduled','event') AND state IN ('queued','running')");
    const resetQuality=changed.some(field=>['enabled','dynamicWindow','qualityMinutes'].includes(field));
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
    return {settings,configRev:revision+1};
  });
}

export function selectAccounts(db, revision, keys, catalog, now=Date.now()) {
  if (!Array.isArray(keys) || keys.some(key => !catalog.some(row => row.accountKey === key))) throw Error('invalid_selection');
  const selected = new Set(keys);
  return withWrite(db, () => {
    checkRevision(db,revision);
    const settings=getSettings(db);
    const old = db.query('SELECT * FROM rules').all();
    for (const rule of old) {
      if (rule.selected && !selected.has(rule.account_key)) db.query('UPDATE rules SET selected=0,rule_rev=rule_rev+1,count401=0,revoked_epoch=NULL,next_quality=NULL,next_html=NULL WHERE rule_id=?').run(rule.rule_id);
    }
    for (const key of selected) {
      const previous=getRule(db,key);
      if (previous?.selected) continue;
      const plan=accountPlan(db,key,settings);
      const ready=previous?null:getAccount(db,key)?.import_ready_at;
      const quality = settings.enabled && plan.autoEnabled && (plan.probe || plan.candy || plan.fingerprint) ? ready??now+plan.qualityMinutes*60000 : null;
      const html = plan.autoEnabled && plan.htmlAuto ? ready??now+plan.htmlMinutes*60000 : null;
      db.query(`INSERT INTO rules(rule_id,account_key,max401,next_quality,next_html) VALUES (?,?,?,?,?) ON CONFLICT(account_key) DO UPDATE SET
        selected=1,rule_rev=rule_rev+1,count401=0,revoked_epoch=NULL,next_quality=excluded.next_quality,next_html=excluded.next_html`).run(crypto.randomUUID(),key,settings.newRule401,quality,html);
    }
    const targets=catalog.filter(row => selected.has(row.accountKey));
    if (!settings.model && targets.length) Object.assign(settings,suggestedModel(targets));
    db.query('UPDATE app_state SET config_rev=config_rev+1,settings_json=? WHERE singleton=1').run(JSON.stringify(settings));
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
