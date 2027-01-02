import {validateSettings,tierKey} from '../domain/settings.mjs';
import {restoreImportDue,getSettings} from './catalog.mjs';
import {recalculateCycles} from './quality-cycle.mjs';

export function listGroups(db) {
  return db.query('SELECT id,name,model,effort,probe,candy,fingerprint,enabled,profiles FROM monitor_groups ORDER BY rowid').all()
    .map(({profiles,...group})=>({...group,...(profiles==='{}'?{}:{planProfiles:JSON.parse(profiles)}),probe:!!group.probe,candy:!!group.candy,fingerprint:!!group.fingerprint,enabled:!!group.enabled}));
}

export function accountPlan(db,key,defaults) {
  const {tier,plan:subscriptionPlan,previous:previousPlan,pending,revision:planRevision,...fields}=db.query(`SELECT g.*,s.tier,s.plan,s.previous,s.pending,s.revision
    FROM accounts a LEFT JOIN subscriptions s USING(account_key) LEFT JOIN group_members m USING(account_key)
    LEFT JOIN monitor_groups g ON g.id=m.group_id WHERE a.account_key=?`).get(key)??{};
  return resolvePlan(defaults,fields.id?fields:null,{tier,subscriptionPlan,previousPlan,pending,planRevision});
}

export function resolvePlan(defaults,group,{tier,subscriptionPlan,previousPlan,pending,planRevision}){
  const autoEnabled=group ? !!group.enabled : defaults.ungroupedEnabled!==false;
  const plan=group ? {...defaults,model:group.model??defaults.model,effort:group.effort??defaults.effort,probe:!!group.probe,candy:!!group.candy,fingerprint:!!group.fingerprint,
    customModels:group.model?[...defaults.customModels,group.model]:defaults.customModels}:defaults;
  const profiles=group?.planProfiles??(group?.profiles && group.profiles!=='{}'?JSON.parse(group.profiles):null);
  const local=tier && profiles && Object.hasOwn(profiles,tier)?profiles[tier]:null;
  const profile=local || (tier && Object.hasOwn(defaults.planProfiles??{},tier)?defaults.planProfiles[tier]:null);
  const profileSource=local?'groupPlan':profile?'globalPlan':group?'group':'global';
  return {...plan,...profile,autoEnabled,profileSource,profileActive:!!profile,subscriptionPlan,previousPlan,planPending:!!pending,planRevision};
}

export function accountScope(db,key) {
  return db.query('SELECT CAST(group_id AS TEXT) AS scope FROM group_members WHERE account_key=?').get(key)?.scope ?? '';
}

export function rememberSubscription(db,key,value,pending,now){
  const tier=tierKey(value);
  if(!tier){
    db.query('UPDATE subscriptions SET pending=1 WHERE account_key=? AND pending=0').run(key);
    return;
  }
  const prior=db.query('SELECT tier,pending FROM subscriptions WHERE account_key=?').get(key);
  if(prior?.tier===tier && prior.pending===+pending)return;
  db.query(`INSERT INTO subscriptions(account_key,plan,tier,pending) VALUES(?,?,?,?) ON CONFLICT(account_key) DO UPDATE SET
    previous=CASE WHEN tier<>excluded.tier THEN plan ELSE previous END,revision=revision+(tier<>excluded.tier),
    plan=excluded.plan,tier=excluded.tier,pending=excluded.pending`).run(key,value.trim(),tier,+pending);
  if(prior?.tier!==tier && now!=null && db.query('SELECT 1 FROM rules WHERE account_key=? AND selected=1').get(key)){
    const plan=accountPlan(db,key,getSettings(db));
    const active=plan.enabled && plan.autoEnabled && (plan.probe || plan.candy || plan.fingerprint);
    db.query('UPDATE rules SET next_quality=CASE WHEN ? THEN coalesce(next_quality,?) END WHERE account_key=?').run(+active,now,key);
  }
}

export const profileModel=`coalesce(json_extract(g.profiles,'$."'||sub.tier||'".model'),json_extract(?,'$."'||sub.tier||'".model'),g.model,?)`;

export function qualityAccountKeys(db,settings){
  const rows=db.query(`SELECT a.account_key,coalesce(g.probe,?) OR coalesce(g.candy,?) OR coalesce(g.fingerprint,?) AS active,
    coalesce(json_extract(g.profiles,'$."'||sub.tier||'"'),json_extract(?,'$."'||sub.tier||'"')) AS profile
    FROM accounts a JOIN rules r USING(account_key) LEFT JOIN subscriptions sub USING(account_key)
    LEFT JOIN group_members m USING(account_key) LEFT JOIN monitor_groups g ON g.id=m.group_id
    WHERE a.present=1 AND r.selected=1 AND coalesce(g.enabled,?)`).iterate(+settings.probe,+settings.candy,+settings.fingerprint,JSON.stringify(settings.planProfiles??{}),+settings.ungroupedEnabled);
  const keys=new Set();
  for(const row of rows){
    const profile=row.profile && JSON.parse(row.profile);
    if(profile?profile.probe || profile.candy || profile.fingerprint:row.active)keys.add(row.account_key);
  }
  return keys;
}

export function changeGroup(db,command,settings,now) {
  if(db.query('SELECT config_rev FROM app_state').get().config_rev!==command.expectedRev)throw Error('revision_conflict');
  const {action,id}=command;
  const group=id?db.query('SELECT * FROM monitor_groups WHERE id=?').get(id):null;
  if(action!=='create' && !(action==='assign' && id===null) && !group)throw Error('invalid_group');
  let affected=[],autoChanged=[];
  if(action==='create' || action==='update'){
    const name=command.name?.trim();
    if(typeof name!=='string' || !name || name.length>64 || /[\x00-\x1f]/.test(name) || name==='未分组')throw Error('invalid_group_name');
    const duplicate=db.query('SELECT id FROM monitor_groups WHERE name=?').get(name);
    if(duplicate && (action==='create' || duplicate.id!==id))throw Error('group_name_conflict');
    const {model=group?.model??settings.model,effort=group?.effort??settings.effort,
      probe=group?!!group.probe:settings.probe,candy=group?!!group.candy:settings.candy,
      fingerprint=group?!!group.fingerprint:settings.fingerprint??false,enabled=group?!!group.enabled:true}=command;
    const {planProfiles=JSON.parse(group?.profiles??'{}')}=command;
    validateSettings({model,effort,probe,candy,fingerprint,enabled,planProfiles});
    const profiles=JSON.stringify(planProfiles);
    if(action==='create')db.query('INSERT INTO monitor_groups(id,name,model,effort,probe,candy,fingerprint,enabled) VALUES(?,?,?,?,?,?,?,?)').run(crypto.randomUUID(),name,model,effort,+probe,+candy,+fingerprint,+enabled);
    else {
      if(group.profiles!==profiles || group.model!==model || group.effort!==effort || group.probe!==+probe || group.candy!==+candy || group.fingerprint!==+fingerprint)affected=members();
      else if(group.enabled!==+enabled)autoChanged=members();
      db.query('UPDATE monitor_groups SET name=?,model=?,effort=?,probe=?,candy=?,fingerprint=?,enabled=? WHERE id=?').run(name,model,effort,+probe,+candy,+fingerprint,+enabled,id);
    }
    if(group?.profiles!==profiles)db.query('UPDATE monitor_groups SET profiles=? WHERE name=?').run(profiles,name);
  }else if(action==='delete'){
    affected=members();
    db.query('DELETE FROM monitor_groups WHERE id=?').run(id);
  }else if(action==='assign'){
    if(!Array.isArray(command.accountKeys) || !command.accountKeys.length)throw Error('invalid_selection');
    for(const key of new Set(command.accountKeys)){
      if(typeof key!=='string' || !db.query("SELECT 1 FROM accounts WHERE account_key=? AND present=1 AND provider='codex'").get(key))throw Error('invalid_selection');
      const previous=db.query('SELECT group_id FROM group_members WHERE account_key=?').get(key);
      if((previous?.group_id??null)===id)continue;
      if(id===null)db.query('DELETE FROM group_members WHERE account_key=?').run(key);
      else db.query('INSERT INTO group_members VALUES(?,?) ON CONFLICT(account_key) DO UPDATE SET group_id=excluded.group_id').run(key,id);
      affected.push(key);
    }
  }else throw Error('invalid_group_action');
  for(const key of affected){
    if(action!=='update'){
      db.query('DELETE FROM single_scope_parked WHERE account_key=?').run(key);
      db.query('UPDATE single_scope_state SET current_key=NULL WHERE current_key=?').run(key);
    }
    const plan=accountPlan(db,key,settings);
    db.query('UPDATE rules SET rule_rev=rule_rev+1,next_quality=?,next_html=?,count401=0,revoked_epoch=NULL WHERE account_key=? AND selected=1')
      .run(settings.enabled && plan.autoEnabled && (plan.probe||plan.candy||plan.fingerprint)?now+plan.qualityMinutes*60000:null,plan.autoEnabled && plan.htmlAuto?now+plan.htmlMinutes*60000:null,key);
    db.query("UPDATE jobs SET state='cancelled',finished_at=?,lease_until=NULL WHERE account_key=? AND state IN ('queued','running')").run(now,key);
  }
  for(const key of autoChanged){
    const plan=accountPlan(db,key,settings);
    db.query('UPDATE rules SET next_quality=?,next_html=? WHERE account_key=? AND selected=1')
      .run(settings.enabled && plan.autoEnabled && (plan.probe||plan.candy||plan.fingerprint)?now+plan.qualityMinutes*60000:null,plan.autoEnabled && plan.htmlAuto?now+plan.htmlMinutes*60000:null,key);
    if(!plan.autoEnabled){
      db.query("UPDATE jobs SET state='cancelled',finished_at=?,lease_until=NULL WHERE account_key=? AND source IN ('scheduled','event') AND state IN ('queued','running')").run(now,key);
      db.query('DELETE FROM resting_events WHERE account_key=?').run(key);
    }
  }
  if(affected.length || autoChanged.length){restoreImportDue(db);recalculateCycles(db,settings,now);}
  db.exec('UPDATE app_state SET config_rev=config_rev+1,routing_rev=routing_rev+1');
  return {groups:listGroups(db)};

  function members(){return db.query('SELECT account_key FROM group_members WHERE group_id=?').all(id).map(row=>row.account_key);}
}
