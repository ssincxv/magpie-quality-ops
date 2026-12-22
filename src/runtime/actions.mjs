import { appState, getAccount,getSettings } from '../db/catalog.mjs';
import { withWrite } from '../db/open.mjs';
import { once } from './queue.mjs';
import { requiredWindows } from '../host/eligibility.mjs';
import { inAccountHours } from '../domain/account-schedule.mjs';

export const holdsFor = (db,key) => db.query('SELECT reason FROM holds WHERE account_key=? ORDER BY reason').all(key).map(row=>row.reason);
export const quotaHeldSince = (db,key) => db.query("SELECT since_at FROM holds WHERE account_key=? AND reason='quota'").get(key)?.since_at ?? null;
export function queueAction(db,{key,jobId=null,ruleId=null,origin,enabled,revision,epoch,requestId=null,schedule=false},now) {
  const actionId=crypto.randomUUID();
  db.query(`INSERT INTO route_actions(action_id,account_key,job_id,rule_id,origin,desired_on,intent_rev,worker_epoch,request_id,status,created_at,schedule_action)
    VALUES(?,?,?,?,?,?,?,?,?,'queued',?,?)`).run(actionId,key,jobId,ruleId,origin,Number(enabled),revision,epoch,requestId,now,Number(schedule));
  return actionId;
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
    db.query("UPDATE route_actions SET status='cancelled' WHERE account_key=? AND status IN ('queued','prepared','uncertain')").run(key);
    const actionId=queueAction(db,{key,enabled,origin:'user',revision:revision+1,epoch:appState(db).worker_epoch,requestId},now);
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
    AND (SELECT count(*) FROM attempts WHERE job_id=j.job_id AND result='pass')=json_array_length(j.options_json,'$.items')`).get(action.job_id,action.account_key);
}

function failedDirectQuality(db,action){
  if(!action.job_id)return false;
  return !!db.query(`SELECT 1 FROM jobs j WHERE j.job_id=? AND j.account_key=? AND j.mode='quality' AND j.state='done'
    AND j.source IN ('manual','batch') AND coalesce(json_extract(j.options_json,'$.channel'),'direct')='direct'
    AND EXISTS(SELECT 1 FROM attempts WHERE job_id=j.job_id AND result='fail')`).get(action.job_id,action.account_key);
}

export function resolveUncertain(db,listed,protectedRouting){
  const actions=db.query("SELECT * FROM route_actions WHERE status='uncertain'").all();
  if(!actions.length)return;
  const observed=new Map(listed.map(row=>[row.accountKey,row.observedOn]));
  withWrite(db,()=>{
    for(const action of actions){
      const key=action.account_key;
      if(protectedRouting.has(key) || typeof observed.get(key)!=='boolean')continue;
      const account=getAccount(db,key);
      if(!account?.present)continue;
      if(account.intent_rev!==action.intent_rev){
        settle(db,action,'cancelled',null,'intent_changed');
        continue;
      }
      const on=Number(observed.get(key));
      if(on!==action.desired_on || account.host_reserve){
        settle(db,action,'conflict',on,'readback_mismatch');
        db.query("UPDATE accounts SET owner='external' WHERE account_key=? AND owner='uncertain'").run(key);
        continue;
      }
      const user=action.origin==='user';
      const held=holdsFor(db,key).length>0;
      let manual=account.manual;
      if(user)manual=on ? (held?'manual_on':'auto') : 'manual_off';
      else if(on && passedDirectQuality(db,action))manual='auto';
      const owner=on?'none':user?'external':'plugin';
      db.query(`UPDATE accounts SET observed_on=?,owner=?,manual=?,override_risk_rev=CASE WHEN ? THEN risk_rev END,
        schedule_suspended=CASE WHEN ? THEN 0 WHEN ? THEN 1 ELSE schedule_suspended END,
        import_pending=CASE WHEN ? THEN 0 ELSE import_pending END WHERE account_key=?`)
        .run(on,owner,manual,Number(manual==='manual_on'),Number(user || on),action.schedule_action,Number(user && on),key);
      settle(db,action,'confirmed',on);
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
        AND (enabled.origin='user' OR (a.quality='healthy' AND enabled.job_id IS NOT NULL))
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

export async function dispatchAction(db,host,action,epoch,signal,now=Date.now) {
  const key=action.account_key;
  const retiring=action.reason_code==='reserve';
  const successor=retiring && replacement(db,key);
  const current=(checkHours=true) => {
    const state=appState(db);
    const account=getAccount(db,key);
    if(signal?.aborted || state.worker_epoch!==epoch || !account?.present || account.intent_rev!==action.intent_rev)return false;
    if(retiring)return !!successor && successor===replacement(db,key);
    const observing=!!db.query('SELECT 1 FROM quality_observations WHERE account_key=?').get(key);
    if(observing && action.desired_on)return false;
    if(action.origin==='user')return true;
    if(account.import_pending)return !action.desired_on;
    const open=inAccountHours(getSettings(db),now());
    if(action.schedule_action)return !checkHours || (action.desired_on ? open && !!account.schedule_suspended && account.manual!=='manual_off' && !holdsFor(db,key).length
      : !open && !account.schedule_override && !!db.query('SELECT 1 FROM rules WHERE account_key=? AND selected=1').get(key));
    if(action.desired_on && !open && !account.schedule_override)return false;
    const policy=action.job_id ? db.query('SELECT policy_rev,rule_rev,source FROM jobs WHERE job_id=?').get(action.job_id):null;
    const manualDirect=action.job_id && ['manual','batch'].includes(policy?.source)
      && (action.desired_on ? passedDirectQuality(db,action) : failedDirectQuality(db,action));
    if(state.paused && !(!action.desired_on && observing) && !manualDirect)return false;
    if(policy && policy.policy_rev!==state.policy_rev)return false;
    if(action.rule_id){
      const rule=db.query('SELECT selected,rule_rev FROM rules WHERE rule_id=? AND account_key=?').get(action.rule_id,key);
      if(!rule || (!rule.selected && policy?.source!=='manual') || policy && policy.rule_rev!==rule.rule_rev)return false;
    }
    if(!action.desired_on && (account.manual==='manual_on' || !holdsFor(db,key).length))return false;
    return true;
  };
  const grabbed=withWrite(db,()=>{
    if(!current()){settle(db,action,'cancelled',null);return false;}
    if(db.query("SELECT 1 FROM route_actions WHERE account_key=? AND status IN ('prepared','sent','uncertain')").get(key)) return false;
    const before=retiring?1:getAccount(db,key).observed_on;
    if(before===null){settle(db,action,'conflict',null,'unknown_routing');return false;}
    return db.query("UPDATE route_actions SET status='prepared',before_on=?,worker_epoch=? WHERE action_id=? AND status='queued'").run(before,epoch,action.action_id).changes===1;
  });
  if(!grabbed) return;
  let wasSent=false;
  try {
    const passed=action.origin==='auto' && action.desired_on===1 && passedDirectQuality(db,action);
    const actual=await host.readRouting(key);
    if(retiring && !(await host.readRouting(successor)).observedOn){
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
    let readback=before;
    if(action.origin==='auto' && action.desired_on===1 && (passed || !before)){
      const model=action.job_id?db.query("SELECT json_extract(options_json,'$.model') AS model FROM jobs WHERE job_id=?").get(action.job_id)?.model:null;
      const snapshot=await host.eligibility(actual,model,{refresh:true});
      if(!current()){settle(db,action,'cancelled',null);return;}
      const allows=snapshot.providerOn===true && snapshot.login==='ok' && snapshot.cooldown==='clear'
        && requiredWindows(snapshot.quota).every(window=>['ok','unlimited'].includes(window.state));
      if(!allows || holdsFor(db,key).length || (!passed && getAccount(db,key).owner!=='plugin')) {settle(db,action,'conflict',before,'restore_blocked');return;}
    }
    if(before!==action.desired_on){
      db.query("UPDATE route_actions SET status='sent',before_on=? WHERE action_id=?").run(before,action.action_id);
      wasSent=true;
      readback=Number((await host.setRouting(key,!!action.desired_on,current,successor||null)).observedOn);
    }
    return withWrite(db,()=>{
      if(!current(!action.schedule_action)){settle(db,action,'conflict',readback,'intent_changed');return;}
      if(retiring){
        if(readback){settle(db,action,'conflict',readback,'readback_mismatch');return;}
        db.query('UPDATE accounts SET host_reserve=0 WHERE account_key=?').run(key);
        const time=now();
        db.query(`UPDATE rules SET next_quality=? WHERE account_key=? AND next_quality<=?
          AND NOT EXISTS(SELECT 1 FROM holds WHERE account_key=rules.account_key)`).run(time+getSettings(db).qualityMinutes*60000,key,time);
        settle(db,action,'confirmed',readback);return 'reserve_closed';
      }
      const lastReopened=readback===1 && !action.desired_on && wasSent && !db.query(`SELECT 1 FROM accounts
        WHERE host_instance=? AND provider=? AND account_key<>? AND present=1 AND observed_on=1`).get(prior.host_instance,prior.provider,key);
      if(lastReopened)readback=0;
      if(readback!==action.desired_on){
        db.query("UPDATE accounts SET observed_on=?,owner='uncertain' WHERE account_key=?").run(readback,key);
        settle(db,action,'conflict',readback,'readback_mismatch');return;
      }
      const held=holdsFor(db,key).length>0;
      const account=getAccount(db,key);
      let manual=account.manual;
      let owner=account.owner;
      if(action.origin==='user') {
        manual=readback ? (held ? 'manual_on':'auto') : 'manual_off';
        owner=readback ? 'none':'external';
      } else if(wasSent || passed){
        owner=readback ? 'none':'plugin';
        if(readback && passed)manual='auto';
      }
      const suspended=action.origin==='user' || readback ? 0:action.schedule_action && (wasSent || account.schedule_suspended) ? 1:account.schedule_suspended;
      const override=action.origin==='user' ? Number(!!readback && !inAccountHours(getSettings(db),now())) : account.schedule_override;
      const directEnable=action.origin==='user' && readback===1;
      db.query(`UPDATE accounts SET host_reserve=?,observed_on=?,manual=?,owner=?,override_risk_rev=?,schedule_suspended=?,schedule_override=?,
        import_pending=CASE WHEN ? THEN 0 ELSE import_pending END WHERE account_key=?`)
        .run(Number(lastReopened),readback,manual,owner,manual==='manual_on' ? account.risk_rev:null,suspended,override,Number(directEnable),key);
      settle(db,action,'confirmed',readback);
    });
  } catch(error) {
    if(error.message==='stale_intent') {settle(db,action,'cancelled',null,'intent_changed');return;}
    const refused=/^(management_http_4\d\d|management_unauthorized|routing_reference_unavailable)$/.test(error.message);
    withWrite(db,()=>{
      settle(db,action,wasSent && !refused ? 'uncertain':'refused',null,refused ? error.message:'host_unreachable');
      if(wasSent && !refused) db.query("UPDATE accounts SET owner='uncertain' WHERE account_key=?").run(key);
    });
  }
}

export function queueImportStops(db,epoch,now){
  withWrite(db,()=>{
    const pending=db.query(`SELECT a.account_key,a.intent_rev FROM accounts a
      WHERE a.present=1 AND a.import_pending=1 AND a.observed_on=1
      AND NOT EXISTS(SELECT 1 FROM route_actions x WHERE x.account_key=a.account_key AND (
        x.status IN ('queued','prepared','sent','uncertain') OR (x.desired_on=0 AND x.intent_rev=a.intent_rev
        AND x.status IN ('refused','conflict') AND x.created_at>?)))`).all(now-60000);
    for(const account of pending)queueAction(db,{key:account.account_key,origin:'auto',enabled:false,revision:account.intent_rev,epoch},now);
  });
}
