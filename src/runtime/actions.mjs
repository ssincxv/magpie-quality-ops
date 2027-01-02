import { appState, getAccount,getSettings } from '../db/catalog.mjs';
import { withWrite } from '../db/open.mjs';
import { once } from './queue.mjs';
import { quotaIsCurrent,requiredWindows } from '../host/eligibility.mjs';
import { inAccountHours,nextOpening } from '../domain/account-schedule.mjs';
import { withinCap } from '../db/stability.mjs';
import { accountPlan, accountScope } from '../db/groups.mjs';

export const holdsFor = (db,key) => db.query('SELECT reason FROM holds WHERE account_key=? ORDER BY reason').all(key).map(row=>row.reason);
export const quotaHeldSince = (db,key) => db.query("SELECT since_at FROM holds WHERE account_key=? AND reason='quota'").get(key)?.since_at ?? null;
export function queueAction(db,{key,jobId=null,ruleId=null,origin,enabled,revision,epoch,requestId=null,schedule=false},now) {
  const actionId=crypto.randomUUID();
  db.query(`INSERT INTO route_actions(action_id,account_key,job_id,rule_id,origin,desired_on,intent_rev,worker_epoch,request_id,status,created_at,schedule_action)
    VALUES(?,?,?,?,?,?,?,?,?,'queued',?,?)`).run(actionId,key,jobId,ruleId,origin,Number(enabled),revision,epoch,requestId,now,Number(schedule));
  return actionId;
}

function chooseTarget(db,scope,key){
  db.query(`INSERT INTO single_scope_state(scope,current_key,initial) VALUES (?,?,0)
    ON CONFLICT(scope) DO UPDATE SET current_key=excluded.current_key,initial=0`).run(scope,key);
}

export function userAction(db,key,enabled,revision,requestId,now) {
  if(typeof enabled!=='boolean') throw Error('invalid_enabled');
  return once(db,requestId,{key,enabled,revision},now,() => {
    const row=getAccount(db,key);
    if(!row?.present) throw Error('account_unavailable');
    if(row.intent_rev!==revision) throw Error('revision_conflict');
    if(enabled && db.query('SELECT 1 FROM quality_observations WHERE account_key=?').get(key))throw Error('observation_conflict');
    if(enabled && row.import_pending && holdsFor(db,key).length)throw Error('import_quality_pending');
    db.query('UPDATE accounts SET intent_rev=intent_rev+1 WHERE account_key=?').run(key);
    db.query("UPDATE route_actions SET status='cancelled' WHERE account_key=? AND status IN ('queued','prepared')").run(key);
    const settings=getSettings(db);
    const stops=[];
    if(enabled && settings.singleAccount && row.kind==='oauth'){
      const scope=accountScope(db,key);
      const queued=db.query("SELECT action_id,account_key FROM route_actions WHERE desired_on=1 AND status='queued'").all();
      for(const action of queued)if(accountScope(db,action.account_key)===scope)db.query("UPDATE route_actions SET status='cancelled' WHERE action_id=?").run(action.action_id);
      const others=db.query(`SELECT a.account_key,a.intent_rev FROM accounts a JOIN rules r USING(account_key)
        WHERE a.account_key<>? AND a.present=1 AND a.kind='oauth' AND a.provider='codex' AND a.host_reserve=0
          AND r.selected=1 AND a.observed_on=1 AND coalesce((SELECT CAST(m.group_id AS TEXT) FROM group_members m WHERE m.account_key=a.account_key),'')=?`).all(key,scope);
      for(const other of others){
        const actionId=queueAction(db,{key:other.account_key,enabled:false,origin:'auto',revision:other.intent_rev,epoch:appState(db).worker_epoch},now);
        db.query("UPDATE route_actions SET reason_code='single_switch' WHERE action_id=?").run(actionId);
        stops.push(actionId);
      }
    }else if(!enabled){
      db.query('DELETE FROM single_scope_parked WHERE account_key=?').run(key);
    }
    const actionId=queueAction(db,{key,enabled,origin:'user',revision:revision+1,epoch:appState(db).worker_epoch,requestId},now);
    if(enabled && settings.singleAccount && row.kind==='oauth' && !stops.length){
      const scope=accountScope(db,key);
      db.query(`UPDATE single_switch_stops SET target_id=? WHERE scope=?
        AND stop_id IN (SELECT action_id FROM route_actions WHERE status='confirmed')
        AND target_id IN (SELECT action_id FROM route_actions JOIN single_scope_state ON account_key=current_key
          WHERE scope=? AND status IN ('queued','prepared','sent','cancelled','refused','conflict'))`)
        .run(actionId,scope,scope);
      chooseTarget(db,scope,key);
    }
    for(const stop of stops)db.query('INSERT INTO single_switch_stops(stop_id,target_id,scope) VALUES (?,?,?)').run(stop,actionId,accountScope(db,key));
    return {actionId,intentRev:revision+1,observedOn:row.observed_on,actionStatus:'queued'};
  });
}

function settle(db,action,status,readback,reason=null) {
  db.query('UPDATE route_actions SET status=?,readback_on=?,reason_code=? WHERE action_id=?').run(status,readback,reason,action.action_id);
  if(action.job_id) db.query('UPDATE history SET after_on=COALESCE(?,after_on),action_status=? WHERE run_id=?').run(readback,status,action.job_id);
}

function passedDirectQuality(db,action){
  if(!action.job_id)return false;
  return !!db.query(`SELECT 1 FROM jobs j WHERE j.job_id=? AND j.account_key=? AND j.mode='quality' AND j.state='done'
    AND coalesce(json_extract(j.options_json,'$.channel'),'direct')='direct' AND json_array_length(j.options_json,'$.items')>0
    AND EXISTS(SELECT 1 FROM attempts WHERE job_id=j.job_id AND result='pass')
    AND NOT EXISTS(SELECT 1 FROM attempts WHERE job_id=j.job_id AND result IN ('fail','limit'))`).get(action.job_id,action.account_key);
}

function failedDirectQuality(db,action){
  if(!action.job_id)return false;
  return !!db.query(`SELECT 1 FROM jobs j WHERE j.job_id=? AND j.account_key=? AND j.mode='quality' AND j.state='done'
    AND j.source IN ('manual','batch') AND coalesce(json_extract(j.options_json,'$.channel'),'direct')='direct'
    AND EXISTS(SELECT 1 FROM attempts WHERE job_id=j.job_id AND result='fail')`).get(action.job_id,action.account_key);
}

export const verificationLifetime=15*60000;

export function needsFailoverCheck(db,scope,key,time){
  return !!db.query(`SELECT 1 FROM single_failovers f JOIN accounts a ON a.account_key=?
    WHERE f.scope=? AND f.started IN (1,2) AND f.source_key<>a.account_key AND
      (f.verified_key IS NOT a.account_key OR f.config_rev IS NOT (SELECT routing_rev FROM app_state)
       OR f.intent_rev IS NOT a.intent_rev OR f.verified_at IS NULL OR f.verified_at<=? OR f.verified_at>?)`)
    .get(key,scope,time-verificationLifetime,time);
}

export function startServing(db,key,time){
  const settings=getSettings(db);
  if(!settings.singleAccount || !db.query('SELECT 1 FROM single_scope_state WHERE current_key=? AND scope=?').get(key,accountScope(db,key)))return;
  if(!db.query("UPDATE quality_cycles SET activated_at=?,blocker=NULL WHERE account_key=? AND phase='healthy'").run(time,key).changes)return;
  const plan=accountPlan(db,key,settings);
  if(settings.enabled && plan.autoEnabled && (plan.probe || plan.candy || plan.fingerprint)){
    db.query('UPDATE rules SET next_quality=? WHERE account_key=? AND selected=1').run(time+plan.qualityMinutes*60000,key);
  }
}

export async function resolveUncertain(engine,listed,protectedRouting){
  const {db,controller}=engine;
  const actions=db.query("SELECT * FROM route_actions WHERE status='uncertain'").all();
  if(!actions.length)return;
  const rows=new Map(listed.map(row=>[row.accountKey,row]));
  for(const action of actions){
    const key=action.account_key,actual=rows.get(key);
    if(controller.signal.aborted)return;
    if(protectedRouting.has(key) || typeof actual?.observedOn!=='boolean' || !getAccount(db,key)?.present)continue;
    const route=routingContext(engine,{...action,reason_code:action.dispatch_reason},controller.signal);
    await finalizeRouting(route,actual,true);
  }
}

function switchTarget(db,action,scope){
  const target=db.query(`SELECT target.account_key,target.action_id FROM single_switch_stops link
    JOIN route_actions target ON target.action_id=link.target_id
    JOIN accounts account ON account.account_key=target.account_key AND account.intent_rev=target.intent_rev
    WHERE link.stop_id=? AND link.scope=? AND target.origin='user' AND target.desired_on=1
      AND target.status='queued' AND account.present=1
      AND NOT EXISTS(SELECT 1 FROM quality_observations WHERE account_key=target.account_key)`).get(action.action_id,scope);
  if(target && accountScope(db,target.account_key)===scope && accountScope(db,action.account_key)===scope)return target;
}

export function reconcileSwitches(db,epoch,now){
  const settled=db.query(`SELECT link.stop_id,link.scope,stop.account_key AS previous,stop.intent_rev,
      stop.status AS stopped,target.status,target.account_key AS destination
    FROM single_switch_stops link JOIN route_actions stop ON stop.action_id=link.stop_id
    JOIN route_actions target ON target.action_id=link.target_id
    WHERE target.status IN ('confirmed','refused','conflict','cancelled')
      AND stop.status NOT IN ('prepared','sent','uncertain')`).all();
  if(!settled.length)return;
  withWrite(db,()=>{
    const settings=getSettings(db);
    for(const item of settled){
      const destinationRow=getAccount(db,item.destination);
      if(item.status!=='confirmed' && settings.singleAccount && destinationRow?.present &&
        (destinationRow.owner==='uncertain' || destinationRow.observed_on && db.query(`SELECT 1 FROM route_actions
          WHERE account_key=? AND desired_on=0 AND status IN ('queued','prepared','sent','uncertain')`).get(item.destination)))continue;
      db.query('DELETE FROM single_switch_stops WHERE stop_id=?').run(item.stop_id);
      if(item.status==='confirmed' && item.stopped==='refused' && settings.singleAccount && !settings.enabled &&
        db.query('SELECT 1 FROM single_failovers WHERE scope=? AND source_key=? AND started=3').get(item.scope,item.previous)){
        const stop=queueAction(db,{key:item.previous,enabled:false,origin:'auto',revision:item.intent_rev,epoch},now);
        db.query("UPDATE route_actions SET reason_code='single_finish',routing_rev=? WHERE action_id=?").run(appState(db).routing_rev,stop);
      }
      if(item.status==='confirmed' || !settings.singleAccount || destinationRow?.present && destinationRow.observed_on)continue;
      const {previous,scope,destination}=item;
      const row=getAccount(db,previous);
      if(!row?.present || row.intent_rev!==item.intent_rev || accountScope(db,previous)!==scope ||
        row.manual==='manual_off' || row.owner==='uncertain' || row.quality!=='healthy' || row.import_pending ||
        holdsFor(db,previous).length ||
        !db.query('SELECT 1 FROM rules WHERE account_key=? AND selected=1').get(previous) ||
        db.query('SELECT 1 FROM quality_observations WHERE account_key=?').get(previous))continue;
      if(!row.observed_on && item.stopped!=='confirmed')continue;
      if(!db.query('UPDATE single_scope_state SET current_key=? WHERE scope=? AND current_key=?').run(previous,scope,destination).changes)continue;
      if(row.observed_on)continue;
      const restore=queueAction(db,{key:previous,enabled:true,origin:'auto',revision:row.intent_rev,epoch},now);
      db.query("UPDATE route_actions SET reason_code='single_restore' WHERE action_id=?").run(restore);
    }
  });
}

function replacement(db,key){
  return db.query(`SELECT a.account_key FROM accounts spare JOIN accounts a
    ON a.host_instance=spare.host_instance AND a.provider=spare.provider AND a.account_key<>spare.account_key
    WHERE spare.account_key=? AND spare.host_reserve=1 AND spare.present=1
      AND a.present=1 AND a.observed_on=1 AND a.host_reserve=0 AND a.import_pending=0
      AND NOT EXISTS(SELECT 1 FROM route_actions pending WHERE pending.account_key=a.account_key
        AND pending.status IN ('queued','prepared','sent','uncertain'))
      AND EXISTS(SELECT 1 FROM route_actions enabled WHERE enabled.account_key=a.account_key
        AND enabled.intent_rev=a.intent_rev AND enabled.status='confirmed' AND enabled.desired_on=1
        AND (enabled.origin='user' OR (a.quality='healthy' AND (enabled.job_id IS NOT NULL OR a.account_key IN (SELECT current_key FROM single_scope_state WHERE current_key IS NOT NULL))))
        AND (a.manual='manual_on' OR NOT EXISTS(SELECT 1 FROM holds WHERE account_key=a.account_key)))
    ORDER BY a.account_key LIMIT 1`).get(key)?.account_key;
}

export function queueReserveStops(db,epoch,now){
  const reserves=db.query(`SELECT account_key,intent_rev FROM accounts a WHERE present=1 AND host_reserve=1
    AND NOT EXISTS(SELECT 1 FROM route_actions x WHERE x.account_key=a.account_key AND
      (x.status IN ('queued','prepared','sent','uncertain') OR (x.status IN ('refused','conflict') AND x.created_at>?)))`).all(now-5000);
  for(const row of reserves){
    const key=row.account_key;
    if(!replacement(db,key))continue;
    const id=queueAction(db,{key,enabled:false,origin:'auto',revision:row.intent_rev,epoch},now);
    db.query("UPDATE route_actions SET reason_code='reserve' WHERE action_id=?").run(id);
  }
}

function routingContext(engine,action,signal){
  const {db,epoch,now}=engine;
  const key=action.account_key;
  const scope=accountScope(db,key);
  const recovering=action.status==='uncertain';
  const revision=action.routing_rev??appState(db).routing_rev;
  const retiring=action.reason_code==='reserve';
  const switching=action.reason_code==='single_switch';
  const restoring=action.reason_code==='single_restore';
  const undo=action.reason_code==='single_undo';
  const finishing=action.reason_code==='single_finish';
  const singleAction=undo || action.reason_code==='single' || switching || restoring || finishing;
  const target=switching?switchTarget(db,action,scope):null;
  const manualEnable=action.origin==='user' && action.desired_on && getSettings(db).singleAccount;
  const handoff=(finishing || action.reason_code==='single') && !action.desired_on && db.query('SELECT 1 FROM single_failovers WHERE scope=? AND source_key=? AND started IN (1,3)').get(scope,key);
  const successor=handoff?engine.single.current(scope):retiring && replacement(db,key);
  const current=(checkHours=true) => {
    const state=appState(db);
    const account=getAccount(db,key);
    if(signal?.aborted || state.worker_epoch!==epoch || !account?.present || account.intent_rev!==action.intent_rev)return false;
    if((switching || action.desired_on) && state.routing_rev!==revision)return false;
    if(account.kind==='key' && action.origin==='auto')return false;
    if(retiring)return !!successor && successor===replacement(db,key);
    const observing=!!db.query('SELECT 1 FROM quality_observations WHERE account_key=?').get(key);
    if(observing && action.desired_on)return false;
    const settings=getSettings(db);
    const single=settings.singleAccount;
    if(undo && (action.desired_on || state.routing_rev!==revision))return false;
    if(finishing && !handoff)return false;
    if(handoff && (!successor || successor===key || state.routing_rev!==revision || engine.single.current(scope)!==successor ||
      accountScope(db,successor)!==scope || engine.single.blocked(successor) || holdsFor(db,successor).length ||
      !db.query("SELECT 1 FROM accounts JOIN rules USING(account_key) WHERE account_key=? AND selected=1 AND present=1 AND observed_on=1 AND quality='healthy' AND owner<>'uncertain' AND manual<>'manual_off'").get(successor)))return false;
    const chosen=single && Boolean(db.query('SELECT 1 FROM single_scope_state WHERE scope=? AND current_key=?').get(scope,key));
    const source=chosen && (manualEnable || action.reason_code==='single' && action.origin==='auto')
      ? db.query('SELECT source_key FROM single_failovers WHERE scope=? AND started IN (1,2,3)').get(scope)?.source_key:null;
    if(single && account.kind!=='key' && action.desired_on && (!chosen || db.query(`SELECT 1 FROM accounts JOIN rules USING(account_key)
      WHERE accounts.account_key<>? AND selected=1 AND present=1 AND kind='oauth' AND provider='codex' AND host_reserve=0
        AND (observed_on=1 OR owner='uncertain')
        AND coalesce((SELECT CAST(m.group_id AS TEXT) FROM group_members m WHERE m.account_key=accounts.account_key),'')=?
        AND (accounts.account_key IS NOT ? OR owner='uncertain')`).get(key,scope,source??null)))return false;
    if(singleAction){
      if(!single || action.desired_on && !chosen)return false;
      if(switching && (!target || switchTarget(db,action,scope)?.action_id!==target.action_id))return false;
      if(action.desired_on){
        if(accountScope(db,key)!==scope || holdsFor(db,key).length || !db.query('SELECT 1 FROM rules WHERE account_key=? AND selected=1').get(key))return false;
        const plan=accountPlan(db,key,settings);
        if((!restoring && !plan.autoEnabled) || (plan.probe || plan.candy || plan.fingerprint) && needsFailoverCheck(db,scope,key,now()))return false;
        const cycle=db.query('SELECT * FROM quality_cycles WHERE account_key=?').get(key);
        if(account.quality!=='healthy' || account.import_pending || !recovering && account.owner==='uncertain' || (cycle?.phase!=='healthy' && !(restoring && cycle?.phase==='retry')) ||
          cycle.finished_at==null)return false;
      }
    }
    if(action.origin==='user')return true;
    if(account.import_pending)return !action.desired_on;
    const open=inAccountHours(getSettings(db),now());
    if(action.schedule_action)return !checkHours || (action.desired_on ? open && !!account.schedule_suspended && account.manual!=='manual_off' && !holdsFor(db,key).length
      : !open && !account.schedule_override && !!db.query('SELECT 1 FROM rules WHERE account_key=? AND selected=1').get(key));
    if(action.desired_on && !open && !account.schedule_override)return false;
    const policy=action.job_id ? db.query('SELECT policy_rev,rule_rev,source FROM jobs WHERE job_id=?').get(action.job_id):null;
    const manualDirect=action.job_id && ['manual','batch'].includes(policy?.source)
      && (action.desired_on ? passedDirectQuality(db,action) : failedDirectQuality(db,action));
    if(state.paused && !(!action.desired_on && observing) && !manualDirect && !switching && !restoring && !finishing && !undo)return false;
    if(action.desired_on && account.manual==='manual_off' && !manualDirect)return false;
    if(policy && policy.policy_rev!==state.policy_rev)return false;
    if(action.rule_id){
      const rule=db.query('SELECT selected,rule_rev FROM rules WHERE rule_id=? AND account_key=?').get(action.rule_id,key);
      if(!rule || (!rule.selected && policy?.source!=='manual') || policy && policy.rule_rev!==rule.rule_rev)return false;
    }
    if(!singleAction && !action.desired_on && (account.manual==='manual_on' || account.manual!=='manual_off' && !holdsFor(db,key).length))return false;
    return true;
  };
  const autoEnable=action.origin==='auto' && !!action.desired_on;
  const passed=autoEnable && passedDirectQuality(db,action);
  return {engine,action,key,scope,revision,retiring,switching,restoring,singleAction,target,manualEnable,successor,current,autoEnable,passed,recovering};
}

async function enableGuard(route,candidate){
  const {engine,current,autoEnable}=route;
  const {db,host,statusByKey,now}=engine;
  const destination=candidate.accountKey;
  const plan=accountPlan(db,destination,getSettings(db));
  const snapshot=await host.eligibility(candidate,plan.model,{refresh:true,quotaSince:quotaHeldSince(db,destination)});
  if(!current())return ()=>false;
  engine.updateAccountStatus(destination,snapshot);
  const quota=snapshot.quota;
  const available=()=>quotaIsCurrent(quota,statusByKey.get(destination),now()) && withinCap(db,destination,quota) &&
    requiredWindows(quota).every(window=>['ok','unlimited'].includes(window.state));
  const usable=status=>status.providerOn===true && status.login==='ok' && status.cooldown==='clear';
  if(!autoEnable && available()){
    const changed=db.query("DELETE FROM holds WHERE account_key=? AND (reason='quota' OR (reason='limit' AND ?))").run(destination,+usable(snapshot)).changes;
    if(changed)db.query('UPDATE accounts SET risk_rev=risk_rev+1 WHERE account_key=?').run(destination);
  }
  return ()=>current() && usable(snapshot) && usable(statusByKey.get(destination)) && available() && !holdsFor(db,destination).length;
}

function rejectRouting(route,readback,reason){
  const {engine,action,key}=route;
  const {db,epoch,now}=engine;
  const account=getAccount(db,key);
  settle(db,action,'conflict',readback,reason);
  if(!account?.present)return;
  db.query(`UPDATE accounts SET observed_on=?,host_reserve=0,quota_check_at=NULL,
    owner=CASE WHEN ? THEN 'none' ELSE 'external' END WHERE account_key=?`).run(readback,readback,key);
  if(!readback || !action.desired_on || !getSettings(db).singleAccount || account.intent_rev!==action.intent_rev)return;
  const stop=queueAction(db,{key,enabled:false,origin:'auto',revision:action.intent_rev,epoch},now());
  db.query("UPDATE route_actions SET reason_code=?,routing_rev=? WHERE action_id=?").run(action.origin==='user'?'single_undo':'single',appState(db).routing_rev,stop);
}

async function finalizeRouting(route,actual,wasSent){
  const {engine,action,key,scope,current,manualEnable,autoEnable,passed,retiring,restoring,singleAction,recovering}=route;
  const {db,now}=engine;
  let readback=Number(actual.observedOn);
  const verify=wasSent && readback && actual.kind==='oauth' && (manualEnable || autoEnable && (recovering || getSettings(db).singleAccount));
  const allowed=verify && current()?await enableGuard(route,actual).catch(()=>()=>false):null;
  return withWrite(db,()=>{
    if(engine.controller.signal.aborted || appState(db).worker_epoch!==engine.epoch)return;
    const expected=recovering?'uncertain':wasSent?'sent':'prepared';
    if(!db.query('SELECT 1 FROM route_actions WHERE action_id=? AND status=?').get(action.action_id,expected))return;
    const prior=getAccount(db,key);
    if(!current(!action.schedule_action))return rejectRouting(route,readback,'intent_changed');
    if(verify && !allowed?.())return rejectRouting(route,readback,'restore_blocked');
    if(retiring){
      if(readback){settle(db,action,'conflict',readback,'readback_mismatch');return;}
      db.query("UPDATE accounts SET host_reserve=0,observed_on=0,owner='plugin' WHERE account_key=?").run(key);
      const time=now();
      db.query(`UPDATE rules SET next_quality=? WHERE account_key=? AND next_quality<=?
        AND NOT EXISTS(SELECT 1 FROM holds WHERE account_key=rules.account_key)`).run(time+getSettings(db).qualityMinutes*60000,key,time);
      settle(db,action,'confirmed',readback);return 'reserve_closed';
    }
    const lastReopened=readback===1 && !action.desired_on && wasSent && !recovering && !db.query(`SELECT 1 FROM accounts
      WHERE host_instance=? AND provider=? AND account_key<>? AND present=1 AND observed_on=1`).get(prior.host_instance,prior.provider,key);
    if(lastReopened)readback=0;
    if(readback!==action.desired_on)return rejectRouting(route,readback,'readback_mismatch');
    const held=holdsFor(db,key).length>0;
    const account=getAccount(db,key);
    let manual=account.manual;
    let owner=account.owner;
    if(action.origin==='user') {
      manual=readback ? (held ? 'manual_on':'auto') : 'manual_off';
      owner=readback ? 'none':'external';
    } else if(wasSent || passed || restoring){
      owner=readback ? 'none':'plugin';
      if(readback && passed)manual='auto';
    }
    const suspended=action.origin==='user' || readback ? 0:action.schedule_action && (wasSent || account.schedule_suspended) ? 1:account.schedule_suspended;
    const override=action.origin==='user' ? Number(!!readback && !inAccountHours(getSettings(db),now())) : account.schedule_override;
    const directEnable=action.origin==='user' && readback===1;
    db.query(`UPDATE accounts SET host_reserve=?,observed_on=?,manual=?,owner=?,override_risk_rev=?,schedule_suspended=?,schedule_override=?,override_until=?,
      import_pending=CASE WHEN ? THEN 0 ELSE import_pending END WHERE account_key=?`)
      .run(Number(lastReopened),readback,manual,owner,manual==='manual_on' ? account.risk_rev:null,suspended,override,action.origin==='user' && override?nextOpening(getSettings(db),now()):account.override_until,Number(directEnable),key);
    if(singleAction && !readback)db.query('INSERT OR IGNORE INTO single_scope_parked(scope,account_key) VALUES (?,?)').run(scope,key);
    if(readback || action.origin==='user')db.query('DELETE FROM single_scope_parked WHERE account_key=?').run(key);
    if(directEnable && getSettings(db).singleAccount)db.query('UPDATE accounts SET quota_check_at=NULL WHERE account_key=?').run(key);
    if(readback && singleAction)db.query('UPDATE single_failovers SET started=1 WHERE scope=? AND started=2 AND verified_key=?').run(scope,key);
    if(readback && singleAction)startServing(db,key,now());
    settle(db,action,'confirmed',readback);
  });
}

export async function dispatchAction(engine,action,signal){
  const {db,host,epoch}=engine;
  const route=routingContext(engine,action,signal);
  const {key,scope,revision,current,retiring,successor,passed,autoEnable,switching,manualEnable,target,singleAction}=route;
  const grabbed=withWrite(db,()=>{
    if(!db.query("SELECT 1 FROM route_actions WHERE action_id=? AND status='queued'").get(action.action_id))return false;
    if(!current()){settle(db,action,'cancelled',null);return false;}
    if(db.query("SELECT 1 FROM route_actions WHERE account_key=? AND status IN ('prepared','sent','uncertain')").get(key)) return false;
    const before=retiring?1:getAccount(db,key).observed_on;
    if(before===null){settle(db,action,'conflict',null,'unknown_routing');return false;}
    return db.query("UPDATE route_actions SET status='prepared',before_on=?,worker_epoch=?,routing_rev=?,dispatch_reason=reason_code WHERE action_id=? AND status='queued'").run(before,epoch,revision,action.action_id).changes===1;
  });
  if(!grabbed) return;
  let wasSent=false;
  try {
    const actual=await host.readRouting(key);
    if(successor && !(await host.readRouting(successor)).observedOn){
      settle(db,action,'conflict',null,'replacement_unavailable');return;
    }
    if(!current()){settle(db,action,'cancelled',null);return;}
    const before=Number(actual.observedOn);
    const prior=getAccount(db,key);
    if(action.origin==='auto' && !prior.host_reserve && before!==prior.observed_on && !(passed && before===1)){
      withWrite(db,()=>{
        settle(db,action,'conflict',before);
        db.query("UPDATE accounts SET observed_on=?,owner='external' WHERE account_key=?").run(before,key);
      });return;
    }
    let canWrite=current;
    if(autoEnable || switching || manualEnable && actual.kind==='oauth'){
      const destination=target?.account_key??key;
      const candidate=switching?await host.readRouting(destination):actual;
      if(!current()){settle(db,action,'cancelled',null);return;}
      canWrite=await enableGuard(route,candidate);
      if(!current()){settle(db,action,'cancelled',null,'intent_changed');return;}
      if(!canWrite() || autoEnable && !passed && !singleAction && getAccount(db,key).owner!=='plugin'){
        if(target)settle(db,target,'conflict',Number(candidate.observedOn),'restore_blocked');
        settle(db,action,'conflict',before,'restore_blocked');return;
      }
      if(switching)chooseTarget(db,scope,destination);
    }
    if(before===action.desired_on)return await finalizeRouting(route,actual,false);
    db.query("UPDATE route_actions SET status='sent',before_on=? WHERE action_id=?").run(before,action.action_id);
    wasSent=true;
    let result;
    try{
      result=await host.setRouting(key,!!action.desired_on,canWrite,successor||null);
      if(typeof result?.observedOn!=='boolean')throw Error('unknown_routing');
    }catch(error){
      if(!getSettings(db).singleAccount || error.message==='stale_intent' || refusedWrite(error))throw error;
      result=await host.readRouting(key).catch(()=>null);
      if(result?.observedOn!==!!action.desired_on)throw error;
    }
    return await finalizeRouting(route,{...actual,...result},true);
  } catch(error) {
    if(target && !wasSent && switchTarget(db,action,scope))settle(db,target,'refused',null,'host_unreachable');
    if(error.message==='stale_intent') {settle(db,action,'cancelled',null,'intent_changed');return;}
    const refused=refusedWrite(error);
    withWrite(db,()=>{
      settle(db,action,wasSent && !refused ? 'uncertain':'refused',null,refused ? error.message:'host_unreachable');
      if(wasSent && error.message==='management_http_400' && !action.desired_on &&
        ['single','single_switch'].includes(action.reason_code) && current() &&
        !db.query("SELECT 1 FROM accounts WHERE present=1 AND provider='codex' AND account_key<>? AND observed_on=1").get(key)){
        if(switching)chooseTarget(db,scope,target.account_key);
        db.query(`INSERT INTO single_failovers(scope,source_key,started)
          SELECT scope,?,3 FROM single_scope_state WHERE scope=?
          ON CONFLICT(scope) DO UPDATE SET source_key=excluded.source_key,started=3 WHERE started=0`).run(key,scope);
      }
      if(wasSent && !refused) db.query("UPDATE accounts SET owner='uncertain' WHERE account_key=?").run(key);
    });
  }
}

function refusedWrite(error){
  return /^(management_http_4\d\d|management_unauthorized|routing_reference_unavailable)$/.test(error.message);
}

export function queueImportStops(db,epoch,now){
  withWrite(db,()=>{
    const pending=db.query(`SELECT a.account_key,a.intent_rev FROM accounts a
      WHERE a.present=1 AND a.kind='oauth' AND a.import_pending=1 AND a.observed_on=1
      AND NOT EXISTS(SELECT 1 FROM route_actions x WHERE x.account_key=a.account_key AND (
        x.status IN ('queued','prepared','sent','uncertain') OR (x.desired_on=0 AND x.intent_rev=a.intent_rev
        AND x.status IN ('refused','conflict') AND x.created_at>?)))`).all(now-60000);
    for(const account of pending)queueAction(db,{key:account.account_key,origin:'auto',enabled:false,revision:account.intent_rev,epoch},now);
  });
}
