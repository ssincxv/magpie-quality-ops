import {getSettings,getAccount,appState} from '../db/catalog.mjs';
import {accountPlan,accountScope} from '../db/groups.mjs';
import {capReached,withinCap,readCap} from '../db/stability.mjs';
import {reconcileDue} from './reconcile.mjs';
import {detectionAllowed,inAccountHours} from '../domain/account-schedule.mjs';
import {preflight,requiredWindows,quotaIsCurrent} from '../host/eligibility.mjs';
import {holdsFor,needsFailoverCheck,queueAction,startServing,verificationLifetime} from './actions.mjs';
import {enqueue,finishQualityBatches,pendingScopeJob} from './queue.mjs';

const minute=60000;
const preparationMargin=20;
const names=new Intl.Collator('en',{numeric:true,sensitivity:'base'});
const pending=(db,key)=>db.query("SELECT 1 FROM route_actions WHERE account_key=? AND status IN ('queued','prepared','sent','uncertain')").get(key);

export class SingleAccount {
  constructor(engine){
    this.engine=engine;
    this.db=engine.db;
    this.leases=new Set();
    this.retry=new Map();
    this.scans=new Map();
    this.fastPolling=new Set();
    this.standbys=new Map(this.db.query('SELECT scope,data FROM single_standbys').all().map(row=>[row.scope,JSON.parse(row.data)]));
    this.rejectedUntil=new Map();
    const now=engine.now();
    this.db.query('DELETE FROM quota_rejections WHERE until_at<=? OR until_at>?').run(now,now+2*minute);
    for(const row of this.db.query('SELECT * FROM quota_rejections').all()){
      this.rejectedUntil.set(row.account_key,performance.now()+row.until_at-now);
    }
    this.waiting=0;
  }

  states(){return new Map(this.db.query('SELECT scope,current_key,initial FROM single_scope_state').all().map(row=>[row.scope,row]));}

  current(scope){return this.db.query('SELECT current_key FROM single_scope_state WHERE scope=?').get(scope)?.current_key??null;}

  isCurrent(key){return this.current(accountScope(this.db,key))===key;}

  clearStandby(scope){
    if(this.standbys.delete(scope))this.db.query('DELETE FROM single_standbys WHERE scope=?').run(scope);
  }

  choose(scope,key){
    if(this.standbys.get(scope)?.source!==key)this.clearStandby(scope);
    this.db.query(`INSERT INTO single_scope_state(scope,current_key,initial) VALUES (?,?,0)
      ON CONFLICT(scope) DO UPDATE SET current_key=excluded.current_key,initial=0`).run(scope,key);
  }

  markInitial(scope){this.db.query('INSERT INTO single_scope_state(scope,current_key,initial) VALUES (?,NULL,0) ON CONFLICT(scope) DO UPDATE SET initial=0').run(scope);}

  rows(settings){
    const {db}=this;
    const positions=new Map(settings.singleQueue.map((key,index)=>[key,index]));
    const rows=db.query(`SELECT a.*,a.account_key AS key,r.rule_id,r.rule_rev,r.next_quality,c.finished_at,c.activated_at,c.phase,c.blocker,observation.next_at,
      coalesce(m.group_id,'') AS scope,coalesce(cap.cap,100) AS usage_cap,
      EXISTS(SELECT 1 FROM holds WHERE account_key=a.account_key AND reason='quota') AS quota_held,
      (SELECT max(j.finished_at) FROM jobs j WHERE j.account_key=a.account_key AND j.state='done'
        AND EXISTS(SELECT 1 FROM attempts WHERE job_id=j.job_id)) AS last_test_at
      FROM accounts a JOIN rules r USING(account_key) LEFT JOIN quality_cycles c USING(account_key)
      LEFT JOIN group_members m USING(account_key) LEFT JOIN monitor_groups g ON g.id=m.group_id
      LEFT JOIN stability_caps cap USING(account_key) LEFT JOIN quality_observations observation USING(account_key)
      WHERE a.present=1 AND a.kind='oauth' AND a.provider='codex' AND r.selected=1 AND coalesce(g.enabled,?)
      AND (a.host_reserve=0 OR a.import_pending=1 OR (a.quality='healthy' AND c.phase='healthy' AND a.manual='auto'))`).all(Number(settings.ungroupedEnabled!==false));
    for(const row of rows){
      row.rank=row.next_at!==null?1:row.import_pending?4:row.quality==='healthy'?0:row.quality==='degraded'?2:3;
      const quota=this.engine.statusByKey.get(row.key)?.quota;
      row.quotaBlocked=!!row.quota_held || !!quota && (quota.lastKnownFull || requiredWindows(quota).some(window=>window?.state==='full') ||
        quota.five?.state==='ok' && quota.five.used>=row.usage_cap);
      const period=quota?.[settings.singleOrder];
      const cap=settings.singleOrder==='five'?row.usage_cap:100;
      row.order=settings.singleOrder==='manual'?positions.get(row.key)??Infinity:
        Number.isFinite(period?.used)?period.used-cap:Infinity;
    }
    return rows.sort((left,right)=>left.rank-right.rank || (left.rank===1?left.next_at-right.next_at:left.order-right.order) || names.compare(left.label,right.label) || left.key.localeCompare(right.key));
  }

  overview(settings,time){
    const states=this.states();
    const groups=Map.groupBy(this.rows(settings),row=>row.scope);
    const accounts=new Map();
    const active=[],waiting=[];
    const queues={};
    const currents={};
    for(const scope of [...groups.keys()].sort()){
      const currentKey=states.get(scope)?.current_key;
      const groupQueue=queues[scope]=[];
      let current=null;
      for(const row of groups.get(scope)){
        const kind=row.key===currentKey && row.observed_on===1?'current':row.next_at!==null?'observation':this.healthy(row)?'healthy':
          row.quality==='degraded'?'degraded':row.import_pending?'import':'pending';
        let nextAt=row.next_quality;
        if(row.next_at!==null)nextAt=row.next_at;
        else if(row.phase==='healthy')nextAt=kind==='current' && !settings.monitorEnabled?(row.activated_at??row.finished_at)+settings.qualityMinutes*minute:null;
        else if(row.import_pending)nextAt=row.import_ready_at??row.next_quality;
        else if(row.quality==='degraded')nextAt=(row.finished_at??row.last_test_at??0)+settings.minimumRestMinutes*minute;
        if(kind==='current'){current={state:kind,position:null,nextAt};continue;}
        if(row.quotaBlocked){accounts.set(row.key,{state:kind,position:null,nextAt:null});continue;}
        waiting.push(row.key);
        accounts.set(row.key,{state:kind,position:groupQueue.push(row.key),nextAt});
      }
      if(current){
        currents[scope]=currentKey;active.push(currentKey);groupQueue.unshift(currentKey);
        accounts.set(currentKey,current);
      }
    }
    return {currentKey:active[0]??null,currents,queues,queue:active.concat(waiting),accounts};
  }

  rejectQuota(key){
    this.db.query('INSERT OR REPLACE INTO quota_rejections VALUES(?,?)').run(key,this.engine.now()+2*minute);
    this.rejectedUntil.set(key,performance.now()+2*minute);
    this.db.query('UPDATE accounts SET quota_check_at=NULL WHERE account_key=?').run(key);
  }

  recentlyRejected(key){
    if(this.rejectedUntil.get(key)>performance.now())return true;
    this.rejectedUntil.delete(key);
    return false;
  }

  exhausted(key){
    if(this.recentlyRejected(key))return true;
    const quota=this.engine.statusByKey.get(key)?.quota;
    return !!quota && (requiredWindows(quota).some(period=>period.state==='full') || capReached(this.db,key,quota));
  }

  blocked(key){
    const status=this.engine.statusByKey.get(key);
    return status?.login==='required' || status?.providerOn===false || status?.cooldown==='active' || this.exhausted(key);
  }

  healthy(row){
    return row.quality==='healthy' && !row.import_pending && row.phase==='healthy' && row.finished_at!=null;
  }

  serviceReady(row,held){
    return row.observed_on===1 && row.next_at==null && row.quality==='healthy' && !row.import_pending && row.manual!=='manual_off' &&
      row.owner!=='uncertain' && !held.length && !this.blocked(row.key);
  }

  nearLimit(row,time,margin=preparationMargin){
    const status=this.engine.statusByKey.get(row.key);
    const quota=status?.quota;
    if(!quota || !quotaIsCurrent(quota,status,time))return null;
    const windows=requiredWindows(quota);
    const near=windows.some(window=>{
      const cap=window===quota.five?row.usage_cap:100;
      return window.state==='ok' && Number.isFinite(window.used) && window.used<cap &&
        window.used>=cap-margin*Math.min(1,cap/40);
    });
    if(near)return true;
    return windows.every(window=>window.state==='unlimited' || window.state==='ok' && Number.isFinite(window.used))?false:null;
  }

  standby(scope,source,time){
    const entry=this.standbys.get(scope);
    if(!entry || entry.source!==source || entry.revision!==appState(this.db).routing_rev ||
      entry.verifiedAt==null || time<entry.verifiedAt || time-entry.verifiedAt>=verificationLifetime)return null;
    const account=getAccount(this.db,entry.key);
    if(!account?.present || account.manual==='manual_off' || account.intent_rev!==entry.intent || account.risk_rev!==entry.risk ||
      accountScope(this.db,entry.key)!==scope || holdsFor(this.db,entry.key).length || this.blocked(entry.key))return null;
    return entry;
  }

  beginFailover(scope,key){
    const ready=this.standby(scope,key,this.engine.now());
    this.clearStandby(scope);
    this.db.query(`INSERT INTO single_failovers(scope,source_key,started) VALUES (?,?,1)
      ON CONFLICT(scope) DO UPDATE SET source_key=excluded.source_key,started=1,
      verified_key=CASE WHEN started=0 AND source_key=excluded.source_key THEN verified_key END`).run(scope,key);
    if(ready)this.db.query('UPDATE single_failovers SET verified_key=?,config_rev=?,intent_rev=?,verified_at=? WHERE scope=?')
      .run(ready.key,ready.revision,ready.intent,ready.verifiedAt,scope);
    this.scans.delete(scope);
  }

  finish(job,cycle,result,time,imported=false){
    const key=job.account_key;
    if(!cycle)return;
    const scope=accountScope(this.db,key);
    const held=holdsFor(this.db,key);
    if(cycle.passed){
      if(this.blocked(key) || held.length){
        if(this.current(scope)===key && !held.length)this.choose(scope,null);
        return;
      }
      const current=this.current(scope);
      const account=getAccount(this.db,key);
      if(account.manual==='manual_off')return;
      const revision=appState(this.db).routing_rev;
      const standby=this.standbys.get(scope);
      if(standby?.jobId===job.job_id && standby.source===current && standby.revision===revision){
        standby.intent=account.intent_rev;
        standby.risk=account.risk_rev;
        standby.verifiedAt=time;
        this.db.query('INSERT OR REPLACE INTO single_standbys VALUES(?,?)').run(scope,JSON.stringify(standby));
      }
      const verified=this.db.query(`UPDATE single_failovers SET verified_key=?,config_rev=?,intent_rev=?,verified_at=?
        WHERE scope=? AND started=1`).run(key,revision,account.intent_rev,time,scope).changes;
      if(verified)this.scans.get(scope)?.checked.delete(key);
      if(current && current!==key && (job.source==='manual' || job.source==='scheduled')){
        if(imported && !verified)this.db.query(`INSERT OR REPLACE INTO single_failovers(scope,source_key,started,verified_key,config_rev,intent_rev,verified_at)
          VALUES (?,?,0,?,?,?,?)`).run(scope,current,key,revision,account.intent_rev,time);
        this.db.query('UPDATE accounts SET quota_check_at=NULL WHERE account_key=? AND observed_on=1').run(current);
      }
      const batchPassed=finishQualityBatches(this.db,job.job_id,scope,time);
      if(account.host_reserve){
        const settings=getSettings(this.db);
        if((!current || current===key) && settings.enabled && accountPlan(this.db,key,settings).autoEnabled &&
          ['manual','batch','scheduled'].includes(job.source) && account.owner!=='uncertain' && !pending(this.db,key) &&
          this.db.query('SELECT 1 FROM rules WHERE account_key=? AND selected=1').get(key)){
          this.choose(scope,key);
          const action=queueAction(this.db,{key,jobId:job.job_id,ruleId:job.rule_id,origin:'auto',enabled:true,
            revision:account.intent_rev,epoch:this.engine.epoch},time);
          this.db.query("UPDATE route_actions SET reason_code='single' WHERE action_id=?").run(action);
        }
        return;
      }
      if(batchPassed){
        this.choose(scope,key);
        return;
      }
      if(job.source==='scheduled'){
        if(!current)this.choose(scope,key);
        return;
      }
      if(job.source==='manual' && !current)this.choose(scope,key);
      return;
    }
    if(this.current(scope)===key){
      const row=this.rows(getSettings(this.db)).find(item=>item.key===key);
      if(row?.observed_on && (held.includes('quota') || this.exhausted(key))){
        this.beginFailover(scope,key);
        this.choose(scope,null);
        return;
      }
      if(row && ['unknown','skip'].includes(result.category) && this.serviceReady(row,held))return;
      this.choose(scope,null);
      if(row&&row.observed_on===1)this.route(row,false,time);
    }
  }

  route(row,enabled,time){
    const {db}=this;
    if(row.observed_on===Number(enabled) || pending(db,row.key) || row.owner==='uncertain')return false;
    if(db.query("SELECT 1 FROM route_actions WHERE account_key=? AND status IN ('refused','conflict') AND created_at>?").get(row.key,time-5000))return false;
    const id=queueAction(db,{key:row.key,enabled,origin:'auto',revision:row.intent_rev,epoch:this.engine.epoch,ruleId:row.rule_id},time);
    db.query("UPDATE route_actions SET reason_code='single' WHERE action_id=?").run(id);
    if(!enabled)db.query('INSERT OR IGNORE INTO single_scope_parked(scope,account_key) VALUES (?,?)').run(row.scope,row.key);
    return true;
  }

  enqueueTest(row,time,failover=false,preparing=false){
    const prefix=preparing?'single:quota:prepare:':failover?'single:quota:':'single:';
    return enqueue(this.db,{key:row.key,source:'scheduled',mode:'quality',dedupe:prefix+crypto.randomUUID()},time);
  }

  prepare(scope,source,row,time,revision){
    const jobId=this.enqueueTest(row,time,true,true);
    this.clearStandby(scope);
    this.standbys.set(scope,{source,key:row.key,revision,jobId});
  }

  async recover(scope,rows,preferred,settings,signal,busy,prepareDue=null){
    const {db,engine}=this;
    const {routing_rev:revision}=appState(db);
    const candidates=rows.filter(row=>(this.healthy(row) || prepareDue && !row.import_pending && (row.phase==null || row.quality==='degraded') && prepareDue(row)) &&
      (!prepareDue || !row.observed_on && !pending(db,row.key)) && row.next_at==null && row.manual!=='manual_off' &&
      row.owner!=='uncertain' && holdsFor(db,row.key).every(reason=>reason==='quota' || reason==='limit' ||
        prepareDue && row.quality==='degraded' && reason==='quality'));
    const previous=this.scans.get(scope);
    const preparing=!!prepareDue;
    const scan=previous?.revision===revision && previous.preparing===preparing?previous:{revision,preparing,checked:new Set()};
    this.scans.set(scope,scan);
    const verified=!preferred && db.query('SELECT verified_key FROM single_failovers WHERE scope=? AND started=1').get(scope)?.verified_key;
    const priority=preferred || candidates.find(row=>row.key===verified && !needsFailoverCheck(db,scope,row.key,engine.now()));
    if(priority && candidates.includes(priority)){
      candidates.splice(candidates.indexOf(priority),1);
      candidates.unshift(priority);
    }
    let budget=2;
    for(const row of candidates){
      const {key}=row;
      const time=engine.now();
      if(this.recentlyRejected(key) || !detectionAllowed(row,settings,time,!!row.host_reserve))continue;
      const wait=this.retry.get(key);
      if(scan.checked.has(key) || wait?.revision===revision && wait.until>time && row.quota_check_at!=null && (!wait.prepareOnly || preparing))continue;
      if(db.query("SELECT 1 FROM route_actions WHERE account_key=? AND status IN ('refused','conflict') AND created_at>?").get(key,time-5000))continue;
      if(budget--<=0)return true;
      let outcome;
      for(let attempt=0;attempt<2;attempt++){
        outcome=await reconcileDue(engine,engine.now(),{candidate:row,preparing});
        const state=appState(db);
        if(signal.aborted || state.worker_epoch!==engine.epoch || state.routing_rev!==revision || busy() ||
          this.current(scope)!==(preferred?.key??null) || getAccount(db,key)?.intent_rev!==row.intent_rev)return true;
        if(outcome==='ready' || outcome==='blocked')break;
      }
      scan.checked.add(key);
      if(outcome==='ready'){
        this.retry.delete(key);
        if(preparing){
          if(this.nearLimit(row,engine.now(),5)){
            this.retry.set(key,{revision,until:engine.now()+minute,prepareOnly:true});
            continue;
          }
          this.prepare(scope,preferred.key,row,engine.now(),revision);
          return true;
        }
        if(needsFailoverCheck(db,scope,row.key,engine.now())){
          const plan=accountPlan(db,key,settings);
          if(plan.probe || plan.candy || plan.fingerprint){
            this.enqueueTest(row,engine.now(),true);
            return true;
          }
        }
        if(row.observed_on===1 || this.route(row,true,engine.now())){
          this.scans.delete(scope);
          this.choose(scope,key);
          if(row.observed_on===1)startServing(db,key,engine.now());
          return true;
        }
      }else{
        const until=outcome==='blocked'?getAccount(db,key).quota_check_at??time+minute:engine.now()+5000;
        this.retry.set(key,{revision,until,unknown:outcome!=='blocked'});
      }
    }
    this.scans.delete(scope);
    return false;
  }

  async plan(time,settings,signal){
    const {db,engine}=this;
    settings=getSettings(db);
    if(signal.aborted || !settings.enabled || !settings.singleAccount)return;
    const revision=appState(db).routing_rev;
    const stale=()=>signal.aborted || appState(db).routing_rev!==revision;
    for(const [key,wait] of this.retry)if(wait.until<=time || wait.revision!==revision)this.retry.delete(key);
    const rows=this.rows(settings);
    const groups=Map.groupBy(rows,row=>row.scope);
    const exhausted=new Set();
    const checking=new Set();
    const states=this.states();
    const scopes=[...groups.keys()].sort();
    const needsRecent=scopes.some(scope=>{const state=states.get(scope);return (!state||state.initial)&&!state?.current_key;});
    let active=new Set();
    if(needsRecent && engine.host.recentConversationAccounts){
      const recent=await engine.host.recentConversationAccounts(engine.catalog,time,signal).catch(()=>new Map());
      if(stale())return;
      active=new Set([...recent.values()].filter(item=>item.inflight).map(item=>item.key));
    }
    const byKey=new Map(rows.map(row=>[row.key,row]));
    const routePending=scope=>db.query(`SELECT 1 FROM route_actions WHERE status IN ('queued','prepared','sent','uncertain')
      AND coalesce((SELECT CAST(m.group_id AS TEXT) FROM group_members m WHERE m.account_key=route_actions.account_key),'')=? LIMIT 1`).get(scope);
    const jobPending=scope=>pendingScopeJob(db,scope,settings,engine.now());
    const heldCache=new Map();
    const held=key=>{if(!heldCache.has(key))heldCache.set(key,holdsFor(db,key));return heldCache.get(key);};
    const allowed=(row,currentCandidate=false)=>{
      const plan=accountPlan(db,row.key,settings);
      return row.present===1 && row.manual!=='manual_off' && row.owner!=='uncertain' &&
        plan.autoEnabled && !held(row.key).includes('quota') &&
        (row.observed_on || !engine.statusByKey.get(row.key)?.quota?.lastKnownFull) &&
        detectionAllowed(row,settings,time,currentCandidate || row.host_reserve && this.healthy(row)) && !this.blocked(row.key);
    };
    const due=row=>{
      const plan=accountPlan(db,row.key,settings);
      if(!(plan.probe || plan.candy || plan.fingerprint))return false;
      if(row.next_at!==null)return row.next_at<=time;
      if(row.phase==null && !row.import_pending && row.quality!=='degraded')return true;
      if(row.quality!=='degraded' && held(row.key).includes('limit'))return row.phase!=='retry' || row.next_quality<=time;
      if(row.quality==='healthy' && !row.import_pending){
        const at=row.phase==='healthy'?(row.activated_at??row.finished_at)+settings.qualityMinutes*minute:row.next_quality??0;
        return at<=time;
      }
      if(row.phase==='retry' && row.quality!=='degraded')return row.next_quality==null || row.next_quality<=time;
      if(row.import_pending)return row.import_ready_at!=null ? row.import_ready_at<=time : row.next_quality==null || row.next_quality<=time;
      if(row.quality==='degraded'){
        return (row.finished_at??row.last_test_at??0)+settings.minimumRestMinutes*minute<=time;
      }
      if(row.blocker && !this.blocked(row.key))return true;
      return row.next_quality==null || row.next_quality<=time;
    };
    const retryable=row=>row.phase==='retry' && row.quality!=='degraded' && !row.import_pending &&
      !row.observed_on && !row.blocker && row.next_at==null && held(row.key).every(reason=>reason==='baseline') && allowed(row);
    for(const scope of scopes){
      if(stale())return;
      const scopeRows=groups.get(scope);
      if(db.query(`SELECT 1 FROM single_switch_stops link JOIN route_actions target ON link.target_id=target.action_id
        WHERE link.scope=? AND (target.status IN ('queued','prepared','sent','uncertain') OR EXISTS(
          SELECT 1 FROM route_actions undo WHERE undo.account_key=target.account_key AND undo.desired_on=0
            AND coalesce(undo.dispatch_reason,undo.reason_code)='single_undo' AND undo.status IN ('queued','prepared','sent','uncertain')))`).get(scope))continue;
      const state=states.get(scope);
      let key=state?.current_key??null;
      let current=key?byKey.get(key)??null:null;
      if(key && accountScope(db,key)===scope && db.query(`SELECT 1 FROM route_actions action JOIN accounts a USING(account_key)
        WHERE action.account_key=? AND action.desired_on=1 AND action.intent_rev=a.intent_rev AND a.present=1
          AND (action.origin='user' OR a.host_reserve=1 OR action.reason_code='single_restore')
          AND action.status IN ('queued','prepared','sent','uncertain')`).get(key))continue;
      if(key && (!current || current.scope!==scope)){this.choose(scope,null);key=null;current=null;}
      const early=db.query('SELECT source_key FROM single_failovers WHERE scope=? AND started=2').get(scope);
      if(early && !routePending(scope)){
        const source=byKey.get(early.source_key);
        if(current && !current.observed_on){
          const standby=this.standbys.get(scope);
          const alternative=scopeRows.some(row=>row.key!==key && row.key!==early.source_key && !row.observed_on && allowed(row) && (this.healthy(row) || due(row)));
          if(standby?.key===key && !alternative){
            const last=db.query('SELECT status FROM route_actions WHERE account_key=? AND desired_on=1 ORDER BY rowid DESC LIMIT 1').get(key);
            standby.retryAt=time+(last?.status==='refused'?minute:5000);
          }else{
            this.clearStandby(scope);
            this.retry.set(key,{revision,until:time+minute,prepareOnly:true});
          }
        }
        if(source?.scope===scope && source.observed_on && !current?.observed_on && this.serviceReady(source,held(source.key)) && allowed(source,true)){
          this.choose(scope,source.key);current=source;key=source.key;
        }
        db.query('UPDATE single_failovers SET started=1 WHERE scope=?').run(scope);
      }
      if(!state || state.initial){
        if(!current){
          const serving=scopeRows.filter(row=>this.serviceReady(row,held(row.key)) && this.healthy(row));
          const preferred=serving.find(row=>active.has(row.key))??serving[0]??scopeRows.find(row=>row.observed_on===1 && allowed(row) && due(row));
          if(preferred){this.choose(scope,preferred.key);current=preferred;key=preferred.key;}
        }
        this.markInitial(scope);
      }
      if(current?.observed_on===0 && (held(key).includes('quota') || this.exhausted(key))){
        this.beginFailover(scope,key);
        this.choose(scope,null);current=null;key=null;
      }
      if(current && current.observed_on===1 && (current.next_at!=null || current.owner==='uncertain' ||
        current.manual==='manual_off' || held(current.key).length || this.blocked(current.key) || !allowed(current,true))){
        const quotaExhausted=held(current.key).includes('quota') || this.exhausted(current.key);
        if(quotaExhausted && !pending(db,current.key))this.beginFailover(scope,current.key);
        if(!quotaExhausted)this.route(current,false,time);
        if(this.blocked(current.key))this.retry.set(current.key,{revision:appState(db).routing_rev,until:current.quota_check_at??time+minute});
        this.choose(scope,null);current=null;key=null;
      }
      const failoverSource=db.query('SELECT source_key FROM single_failovers WHERE scope=? AND started IN (1,2,3)').get(scope)?.source_key;
      const confirmed=current?.observed_on===1 && this.serviceReady(current,held(key)) && !pending(db,key);
      const observedOthers=scopeRows.filter(row=>row.observed_on===1 && row.key!==key && (confirmed || row.key!==failoverSource));
      if(observedOthers.length){
        for(const row of observedOthers)this.route(row,false,time);
        continue;
      }
      const job=jobPending(scope);
      if(job){
        if(job.mode==='quality' && (!current || !this.serviceReady(current,held(current.key))))checking.add(scope);
        continue;
      }
      if(current && current.observed_on===1){
        this.db.query('DELETE FROM single_failovers WHERE scope=?').run(scope);
        const near=this.healthy(current) && this.nearLimit(current,time);
        if(near===false)this.clearStandby(scope);
        const standby=near && this.standby(scope,key,time);
        if(standby && !(standby.retryAt>time) && this.nearLimit(current,time,5) && !routePending(scope)){
          const target=byKey.get(standby.key);
          if(target && this.healthy(target) && !target.observed_on && allowed(target)){
            const result=await reconcileDue(engine,engine.now(),{candidate:target});
            if(stale() || jobPending(scope) || routePending(scope) || this.current(scope)!==key)continue;
            const now=engine.now();
            if(result==='ready' && this.standby(scope,key,now)===standby && this.nearLimit(current,now,5) &&
              !this.nearLimit(target,now,5) && this.route(target,true,now)){
              this.beginFailover(scope,key);
              db.query('UPDATE single_failovers SET started=2 WHERE scope=?').run(scope);
              this.choose(scope,target.key);
              this.standbys.set(scope,standby);
              continue;
            }
            if(this.standbys.get(scope)===standby){
              this.clearStandby(scope);
              this.retry.set(target.key,{revision,until:now+minute,prepareOnly:true});
            }
          }else this.clearStandby(scope);
        }
        const prepare=near && !standby;
        if(!prepare)this.scans.delete(scope);
        if(!(settings.monitorEnabled && this.healthy(current)) && allowed(current,true) && due(current) && !pending(db,key))this.enqueueTest(current,time);
        else {
          const first=scopeRows.find(row=>row.import_pending && row.key!==key && allowed(row) && due(row) && !pending(db,row.key));
          if(first)this.enqueueTest(first,time);
          else if(prepare && !routePending(scope)){
            const plan=accountPlan(db,key,settings);
            if(plan.probe || plan.candy || plan.fingerprint){
              const busy=()=>routePending(scope)||jobPending(scope);
              if(await this.recover(scope,scopeRows,current,settings,signal,busy,due))continue;
              if(stale() || busy() || this.current(scope)!==key)continue;
              heldCache.clear();
              const retry=scopeRows.find(row=>retryable(row) && due(row));
              if(retry)this.prepare(scope,key,retry,engine.now(),revision);
            }
          }
        }
        continue;
      }
      if(routePending(scope))continue;
      const busy=()=>routePending(scope)||jobPending(scope);
      if(await this.recover(scope,scopeRows,current,settings,signal,busy)){
        checking.add(scope);
        continue;
      }
      if(stale())return;
      await reconcileDue(engine,engine.now(),{waitingScope:scope});
      if(stale())return;
      if(busy() || this.current(scope)!==key)continue;
      heldCache.clear();
      let selected=false;
      for(const row of scopeRows){
        if(row.observed_on===1 || !allowed(row))continue;
        if(this.healthy(row))continue;
        if(due(row)){
          this.choose(scope,row.key);
          this.enqueueTest(row,time);
          selected=true;break;
        }
      }
      if(!selected && db.query('SELECT 1 FROM single_failovers WHERE scope=? AND started=1').get(scope)){
        const retry=scopeRows.find(row=>retryable(row) &&
          db.query(`SELECT dedupe_key FROM jobs WHERE account_key=? AND mode='quality'
            ORDER BY rowid DESC LIMIT 1`).get(row.key)?.dedupe_key.startsWith('single:quota:prepare:'));
        if(retry){
          const plan=accountPlan(db,retry.key,settings);
          if(plan.probe || plan.candy || plan.fingerprint){
            this.choose(scope,retry.key);
            this.enqueueTest(retry,time,true);
            selected=true;
          }
        }
      }
      const retryPending=scopeRows.some(row=>{
        const wait=this.retry.get(row.key);
        return wait?.unknown && wait.revision===revision && wait.until>engine.now() && row.manual!=='manual_off' && this.healthy(row);
      });
      if(selected)checking.add(scope);
      else{
        this.choose(scope,null);
        if(!retryPending)exhausted.add(scope);
      }
    }
    if(stale())return;
    if(exhausted.size===scopes.length){
      db.query('INSERT OR REPLACE INTO single_exhausted VALUES(1,?,?)').run(time,revision);
    }else if(db.query('SELECT 1 FROM single_exhausted').get()){
      db.exec('DELETE FROM single_exhausted');
    }
    if(!this.waiting)return;
    const available=new Map();
    for(const row of rows)if(!exhausted.has(row.scope))available.set(row.key,checking.has(row.scope));
    return available;
  }

  limits(){
    const {host,catalog}=this.engine;
    if(!host.accountConcurrency)return null;
    if(!this.reading || !this.reading.pending && this.reading.until<=performance.now()){
      const reading={until:performance.now()+1000,pending:true,existing:new WeakSet([...this.leases].filter(lease=>lease.responding))};
      const retryStaleLoad=()=>{
        const now=performance.now();
        if(now<reading.until)return false;
        reading.until=now+1000;
        return true;
      };
      reading.values=host.accountConcurrency(catalog,{retryStaleLoad}).finally(()=>{reading.pending=false;});
      this.reading=reading;
    }
    return this.reading;
  }

  hasCapacity(key,reading,snapshot){
    if(!this.engine.host.accountConcurrency)return true;
    if(!snapshot || snapshot!==this.reading || snapshot.until<=performance.now() || !Number.isSafeInteger(reading?.limit))return false;
    if(reading.limit===0)return true;
    if(!Number.isSafeInteger(reading.used) || reading.used<0)return false;
    let existing=0,added=0;
    for(const lease of this.leases)if(lease.key===key){
      if(snapshot.existing.has(lease))existing++;
      else added++;
    }
    return Math.max(existing,reading.used)+added<reading.limit;
  }

  async acquire(model,signal){
    if(this.waiting>=128)throw Error('single_queue_full');
    signal.throwIfAborted();
    this.waiting++;
    const pending=this.waitForAccount(model,signal);
    const cancelled=Promise.withResolvers();
    const abort=()=>cancelled.reject(signal.reason);
    try{
      signal.addEventListener('abort',abort,{once:true});
      if(signal.aborted)abort();
      return await Promise.race([pending,cancelled.promise]);
    }catch(error){
      if(signal.aborted)void pending.then(late=>late.release(),()=>{});
      throw error;
    }finally{
      signal.removeEventListener('abort',abort);
      this.waiting--;
    }
  }

  async waitForAccount(model,signal){
    const {engine,db}=this;
    const refreshAfter=new Map();
    let deadline=engine.now()+2*minute;
    let monotonicDeadline=performance.now()+2*minute;
    const expired=()=>engine.now()>=deadline || performance.now()>=monotonicDeadline;
    while(true){
      signal.throwIfAborted();
      const settings=getSettings(db);
      if(!settings.enabled || !settings.singleAccount)throw Error('single_disabled');
      const states=db.query('SELECT scope,current_key FROM single_scope_state WHERE current_key IS NOT NULL').all();
      const reading=states.length?this.limits():null;
      const limits=await reading?.values;
      signal.throwIfAborted();
      for(const state of states){
        const {scope,current_key:key}=state;
        const target=engine.catalog.find(row=>row.accountKey===key && row.models.some(entry=>entry.id===model));
        if(!target || refreshAfter.get(key)>performance.now() || !this.hasCapacity(key,limits?.get(key),reading))continue;
        const ready=()=>{
          const latest=getSettings(db);
          if(!latest.enabled || !latest.singleAccount || this.current(scope)!==key || accountScope(db,key)!==scope)return false;
          const row=getAccount(db,key);
          return row?.present===1 && row.host_reserve===0 && row.observed_on===1 && row.quality==='healthy' &&
            !row.import_pending && row.manual!=='manual_off' && row.owner!=='uncertain' &&
            (row.schedule_override && row.override_until>engine.now() || inAccountHours(latest,engine.now())) &&
            db.query('SELECT 1 FROM rules WHERE account_key=? AND selected=1').get(key) && accountPlan(db,key,latest).autoEnabled &&
            !db.query('SELECT 1 FROM quality_observations WHERE account_key=?').get(key) &&
            !pending(db,key) && !holdsFor(db,key).length && !this.blocked(key);
        };
        if(ready()){
          const usage={key,usage_cap:readCap(db,key)?.cap??100};
          const fast=this.fastPolling.has(key) || this.nearLimit(usage,engine.now(),10);
          const snapshot=await engine.host.eligibility(target,model,{refresh:true,maxQuotaAge:fast?5000:60000}).catch(()=>null);
          signal.throwIfAborted();
          if(!snapshot)continue;
          engine.updateAccountStatus(key,snapshot);
          const latestReading=this.limits();
          const latestLimits=await latestReading?.values;
          signal.throwIfAborted();
          if(this.hasCapacity(key,latestLimits?.get(key),latestReading) && ready() && snapshot.providerOn && !preflight(snapshot) && withinCap(db,key,snapshot.quota) && quotaIsCurrent(snapshot.quota,engine.statusByKey.get(key),engine.now())){
            const time=engine.now();
            if(this.nearLimit(usage,time,10) && time-snapshot.quota.report?.readAt>=5000){
              refreshAfter.set(key,performance.now()+5000);
              continue;
            }
            refreshAfter.delete(key);
            const standby=this.nearLimit(usage,time,5) && this.standby(scope,key,time);
            if(standby && !(standby.retryAt>time))continue;
            if(expired())throw Error('single_not_ready');
            const lease={key,controller:new AbortController(),responding:false};
            this.leases.add(lease);
            return {target,ready,signal:lease.controller.signal,touch(){lease.responding=true;},release:()=>this.leases.delete(lease)};
          }
        }
      }
      const available=await engine.tick();
      signal.throwIfAborted();
      if(available){
        const candidates=engine.catalog.filter(row=>available.has(row.accountKey) && row.models.some(entry=>entry.id===model));
        if(!candidates.length)throw Error('single_no_accounts');
        if(candidates.some(row=>available.get(row.accountKey) && !refreshAfter.has(row.accountKey))){
          deadline=engine.now()+2*minute;
          monotonicDeadline=performance.now()+2*minute;
        }else if(expired())throw Error('single_not_ready');
      }
      if(!available && expired())throw Error('single_not_ready');
      await Bun.sleep(100);
    }
  }
}
