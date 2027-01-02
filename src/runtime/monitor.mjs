import {appState,getAccount,getRule,getSettings} from '../db/catalog.mjs';
import {accountPlan,accountScope,profileModel} from '../db/groups.mjs';
import {withinCap} from '../db/stability.mjs';
import {detectionAllowed} from '../domain/account-schedule.mjs';
import {modelIssue} from '../domain/settings.mjs';
import {checkAnswer,evaluateShort,grade,questions,shortQuestion,summarize} from '../domain/monitor.mjs';
import {preflight,quotaIsCurrent} from '../host/eligibility.mjs';

const hour=3600000;
const sampleLimit=200;

function historyOf(data){
  return Array.isArray(data.deepHistory)?data.deepHistory:data.deep?[data.deep]:[];
}

function isCompleteDeep(result){
  return result?.status!=='blocked' && result?.status!=='interrupted' && result?.valid===20;
}

function asOf(data,now){
  const current=Math.floor(now/hour)*hour;
  const futureSamples=data.samples.filter(sample=>sample.at>now);
  const futureBuckets=new Set(futureSamples.map(sample=>Math.floor(sample.at/hour)*hour));
  data.samples=data.samples.filter(sample=>sample.at<=now).slice(0,sampleLimit);
  data.trend=data.trend.filter(point=>point.at>current-168*hour && point.at<=current && !futureBuckets.has(point.at));
  if(futureSamples.length && data.samples.length){
    data.trend=data.trend.filter(point=>point.at!==current);
    data.trend.push({at:current,score:summarize(data.samples).score});
  }
  const visibleHistory=historyOf(data).filter(result=>result.at<=now).sort((left,right)=>right.at-left.at);
  if(data.deepHistory)data.deepHistory=visibleHistory;
  if(data.statusAt>now){delete data.status;delete data.statusAt;}
  const selected=visibleHistory.find(isCompleteDeep)??visibleHistory[0];
  if(selected){
    data.deep=selected.replies===undefined?{...selected,replies:selected.valid,valid:null,score:null,grade:null}:selected;
    const latest=visibleHistory[0];
    if(latest!==selected || latest.status)data.deepAttempt=latest;
    else delete data.deepAttempt;
  }else{
    delete data.deep;
    delete data.deepAttempt;
  }
  data.trend.sort((left,right)=>left.at-right.at);
  if(data.trend.length)data.trend[data.trend.length-1].score=summarize(data.samples).score;
  if(data.lastAt>now)data.lastAt=null;
  if(data.dogAt>now){data.dogAt=null;data.dogSkipped=false;}
  if(data.cialloAt>now)data.cialloAt=null;
  return data;
}

export class ProbeMonitor {
  constructor(engine){
    this.engine=engine;
    this.db=engine.db;
    this.active=new Map();
  }

  drain(){return Promise.allSettled([...this.active.values()].map(task=>task.promise));}

  preempt(key,single){
    for(const task of this.active.values()){
      if(task.key===key || single && task.scope===accountScope(this.db,key))task.controller.abort();
    }
  }

  load(key,model){
    const row=this.db.query('SELECT data,dog_at,ciallo_at FROM probe_monitor WHERE account_key=? AND model=?').get(key,model);
    const data=row?JSON.parse(row.data):{samples:[],trend:[]};
    if(data.scoring!==2){data.trend=[];data.scoring=2;}
    data.dogAt=row?.dog_at??null;
    data.cialloAt=row?.ciallo_at??null;
    return data;
  }

  read(key,model){
    return asOf(structuredClone(this.load(key,model)),this.engine.now());
  }

  detail(key){
    if(!getAccount(this.db,key)?.present)throw Error('account_unavailable');
    const {model}=accountPlan(this.db,key,getSettings(this.db));
    const data=this.read(key,model),task=this.active.get(key);
    return {...data,model,summary:summarize(data.samples),running:task?.kind??null,progress:task?.progress??0};
  }

  plan(key,auto,deep){
    const {engine,db}=this,now=engine.now(),row=getAccount(db,key);
    if(engine.controller.signal.aborted || appState(db).worker_epoch!==engine.epoch || !row?.present || row.kind!=='oauth' || row.provider!=='codex')return;
    const plan=accountPlan(db,key,getSettings(db));
    if(auto && (!plan.monitorEnabled || !plan.enabled || !plan.autoEnabled || !row.observed_on || row.manual==='manual_off' || !getRule(db,key)?.selected || plan.singleAccount && !engine.single.isCurrent(key)))return;
    if(row.import_pending || row.import_ready_at>now || row.rest_until>now && plan.restEnabled || !detectionAllowed(row,plan,now,!auto))return;
    const scope=accountScope(db,key);
    const conflict=other=>other===key || plan.singleAccount && accountScope(db,other)===scope;
    if([...engine.activeAccounts.keys(),...engine.routingWrites].some(conflict) || [...this.active.keys()].some(other=>other!==key && conflict(other)))return;
    if(db.query("SELECT 1 FROM jobs WHERE account_key=? AND state IN ('queued','running') AND due_at<=?").get(key,now))return;
    if(db.query("SELECT 1 FROM holds WHERE account_key=? AND reason IN ('quota','limit','login')").get(key))return;
    const account=engine.catalog.find(item=>item.accountKey===key);
    if(deep && !plan.profileActive)plan.effort='high';
    if(!account || modelIssue(plan,account))return;
    return {plan,account,scope};
  }

  tick(){
    const settings=getSettings(this.db);
    for(const task of this.active.values()){
      const next=this.plan(task.key,task.auto,task.kind==='deep');
      if(!next || next.plan.planRevision===task.plan.planRevision && !this.current(task,next))task.controller.abort();
    }
    if(!settings.monitorEnabled || !settings.enabled || this.active.size>=4)return;
    const now=this.engine.now(),dogDue=now-settings.monitorSeconds*1000,cialloDue=now-settings.cialloSeconds*1000;
    for(const row of this.db.query(`SELECT a.account_key,p.dog_at,p.ciallo_at,p.last_at
      FROM rules r JOIN accounts a USING(account_key) LEFT JOIN group_members m USING(account_key) LEFT JOIN monitor_groups g ON g.id=m.group_id
      LEFT JOIN subscriptions sub USING(account_key)
      LEFT JOIN probe_monitor p ON p.account_key=a.account_key AND p.model=${profileModel}
      WHERE r.selected=1 AND a.present=1 AND a.observed_on=1 AND coalesce(g.enabled,?)
        AND a.kind='oauth' AND a.provider='codex' AND a.manual<>'manual_off' AND a.import_pending=0
        AND (p.dog_at IS NULL OR p.dog_at<=? OR p.dog_at>? OR p.ciallo_at<=? OR p.ciallo_at>?)
      ORDER BY p.last_at,a.account_key`).iterate(JSON.stringify(settings.planProfiles),settings.model,+settings.ungroupedEnabled,dogDue,now,cialloDue,now)){
      if(this.active.size>=4)break;
      const key=row.account_key;
      if(this.active.has(key))continue;
      const dog=row.dog_at==null || row.dog_at>now || row.dog_at<=dogDue;
      const ciallo=row.dog_at!=null && row.dog_at<=now && row.ciallo_at!=null && (row.ciallo_at>now || row.ciallo_at<=cialloDue);
      if(row.last_at!=null && row.last_at<=now && row.last_at>Math.max(row.dog_at??-1,row.ciallo_at??-1) && now-row.last_at<60000)continue;
      this.start(key,ciallo?'ciallo':'dog',true,dog);
    }
  }

  current(task,next){
    if(task.signal.aborted)return false;
    next??=this.plan(task.key,task.auto,task.kind==='deep');
    return next && next.scope===task.scope && next.plan.planRevision===task.plan.planRevision && next.plan.model===task.plan.model && next.plan.effort===task.plan.effort;
  }

  start(key,kind,auto=false,dogDue=false){
    if(typeof key!=='string' || !['mix','dog','ciallo','deep','cancel'].includes(kind))throw Error('invalid_monitor');
    if(kind==='cancel'){this.active.get(key)?.controller.abort();return {ok:true};}
    const config=this.plan(key,auto,kind==='deep');
    if(!config || this.active.has(key) || this.active.size>=4){
      if(auto)return;
      throw Error('monitor_conflict');
    }
    const controller=new AbortController();
    const signal=AbortSignal.any([controller.signal,this.engine.controller.signal,AbortSignal.timeout(kind==='deep'?720000:180000)]);
    const task={...config,key,kind,requestedKind:kind,signal,controller,auto,dogDue,progress:0};
    this.active.set(key,task);
    task.promise=Promise.resolve().then(()=>this.run(task)).catch(()=>{this.engine.lastError='monitor_failed';}).finally(()=>this.active.delete(key));
    return {ok:true};
  }

  async run(task){
    const {key,plan,account,signal,auto}=task,{engine,db}=this;
    const collision=auto && task.dogDue && task.kind==='ciallo';
    const started=engine.now();
    const raw=this.load(key,plan.model);
    const data=asOf(structuredClone(raw),started);
    if(collision && data.dogSkipped)task.kind='dog';
    const {kind}=task;
    const deep=kind==='deep';
    const rotation=auto?'autoRotation':'manualRotation';
    const recent=(data[rotation]??data.samples).filter(sample=>sample.at<=started && sample.auto===auto && sample.kind!=='ciallo' && (auto || sample.kind!=='dog')).slice(0,4);
    const deck=deep?questions():[shortQuestion(auto && kind==='dog'?'mix':kind,recent,auto)];
    if(!deep)task.kind=deck[0].kind;
    if(auto)data.lastAt=started;
    let hits=0,valid=0,replies=0,attempts=0,blocked=false;
    try{
      for(const item of deck){
        if(!this.current(task))break;
        const snapshot=await engine.host.eligibility(account,plan.model,{refresh:true});
        if(!this.current(task))break;
        const status=engine.statusForQuota?.(key,snapshot.quota)??engine.statusByKey.get(key);
        if(Number.isFinite(snapshot.quota?.report?.readAt))engine.updateAccountStatus(key,snapshot);
        if(engine.planConflicts?.has(key))await engine.reload();
        if(!this.current(task))break;
        if(preflight(snapshot) || snapshot.providerOn===false || !quotaIsCurrent(snapshot.quota,status,engine.now()) || !withinCap(db,key,snapshot.quota)){blocked=true;break;}
        let sent=engine.now();
        const onSend=()=>{sent=engine.now();};
        const initial=engine.statusByKey.get(key);
        const guard=()=>{
          const latest=engine.statusByKey.get(key);
          const reading=latest && latest!==initial?{...snapshot,...latest}:snapshot;
          return this.current(task) && reading.quota && reading.providerOn!==false && !preflight(reading) &&
            quotaIsCurrent(reading.quota,latest,engine.now()) && withinCap(db,key,reading.quota);
        };
        let reply;
        attempts++;
        try{reply=await engine.host.runPinned(account,plan,item.prompt,deep || item.answer!==undefined?'只输出答案的 JSON 值，不要解释或使用 Markdown。':'',signal,{onSend,guard});}
        catch(error){
          if(error.message==='stale_intent'){attempts--;blocked=true;break;}
          reply={outcome:'unknown'};
        }
        if(auto){
          data.lastAt=sent;
          if(task.dogDue || kind==='dog')data.dogAt=sent;
          if(data.cialloAt==null || kind==='ciallo' || collision)data.cialloAt=sent;
          if(task.dogDue)data.dogSkipped=kind==='ciallo';
        }
        if(!this.current(task))break;
        const at=engine.now();
        task.progress++;
        if(deep){
          if(reply?.outcome==='completed' && typeof reply.text==='string' && reply.text.trim()){
            replies++;
            const hit=checkAnswer(reply.text,item.answer);
            if(hit!==null)valid++;
            if(hit)hits++;
          }
        }else{
          data.samples.unshift({kind:item.kind,auto,at,plan:plan.subscriptionPlan,effort:plan.effort,ms:Math.max(0,at-sent),...evaluateShort(item,reply)});
          if(item.kind!=='ciallo' && (auto || kind==='mix'))data[rotation]=[{kind:item.kind,auto,at},...recent].slice(0,4);
          data.samples.length=Math.min(sampleLimit,data.samples.length);
          const bucket=Math.floor(at/hour)*hour;
          data.trend=data.trend.filter(point=>point.at<bucket && point.at>bucket-168*hour);
          data.trend.push({at:bucket,score:summarize(data.samples).score});
        }
        if(['limit','model_unavailable'].includes(reply?.outcome) || ['unattributed_429','gateway_http_401','gateway_http_403'].includes(reply?.code)){
          blocked=true;break;
        }
      }
    }catch{blocked=true;}
    if(appState(db).worker_epoch!==engine.epoch || !getAccount(db,key)?.present)return;
    const latest=accountPlan(db,key,getSettings(db));
    if(latest.planRevision!==plan.planRevision){
      const next=!signal.aborted && this.plan(key,auto,deep);
      if(next){
        Object.assign(task,next,{progress:0,kind:task.requestedKind});
        return this.run(task);
      }
      return;
    }
    if(latest.model!==plan.model)return;
    data.status=blocked?'blocked':task.progress<deck.length?'interrupted':'done';
    data.statusAt=engine.now();
    if(deep){
      const score=valid?Math.round(100*hits/valid):null;
      const history=historyOf(raw);
      history.unshift({at:data.statusAt,plan:plan.subscriptionPlan,effort:plan.effort,status:data.status,reason:blocked?'provider':data.status==='interrupted'?'interrupted':valid<deck.length?'incomplete_response':null,
        sent:attempts,hits,replies,valid,score,grade:valid===deck.length?grade(score):null,complete:data.status==='done' && valid===deck.length});
      const lastGood=history.filter(item=>item.at<=data.statusAt && isCompleteDeep(item)).sort((left,right)=>right.at-left.at)[0];
      data.deepHistory=history.slice(0,20);
      if(lastGood && !data.deepHistory.includes(lastGood))data.deepHistory[19]=lastGood;
      const futureGood=history.find(item=>item.at>data.statusAt && isCompleteDeep(item));
      if(futureGood && !data.deepHistory.includes(futureGood))data.deepHistory[data.deepHistory[19]===lastGood?18:19]=futureGood;
    }else data.deepHistory=historyOf(raw);
    const savedAt=engine.now();
    const currentSamples=data.samples.filter(sample=>sample.at<=savedAt);
    const futureSamples=raw.samples.filter(sample=>sample.at>savedAt).slice(0,sampleLimit-currentSamples.length);
    data.samples=[...futureSamples,...currentSamples];
    const futureBuckets=new Set(futureSamples.map(sample=>Math.floor(sample.at/hour)*hour));
    const futureTrend=raw.trend.filter(point=>point.at>savedAt || futureBuckets.has(point.at));
    data.trend=[...data.trend.filter(point=>!futureTrend.some(item=>item.at===point.at)),...futureTrend].sort((left,right)=>left.at-right.at);
    delete data.deep;
    delete data.deepAttempt;
    const {dogAt,cialloAt,...record}=data;
    db.query(`INSERT INTO probe_monitor(account_key,model,last_at,score,data,dog_at,ciallo_at,sample_at) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(account_key) DO UPDATE SET model=excluded.model,last_at=excluded.last_at,score=excluded.score,data=excluded.data,
        dog_at=excluded.dog_at,ciallo_at=excluded.ciallo_at,sample_at=excluded.sample_at`)
      .run(key,plan.model,data.lastAt??null,summarize(data.samples).score,JSON.stringify(record),dogAt,cialloAt,data.samples[0]?.at??null);
  }
}
