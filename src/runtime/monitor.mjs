import {appState,getAccount,getRule,getSettings} from '../db/catalog.mjs';
import {accountPlan,accountScope} from '../db/groups.mjs';
import {withinCap} from '../db/stability.mjs';
import {detectionAllowed} from '../domain/account-schedule.mjs';
import {modelIssue} from '../domain/settings.mjs';
import {correct,grade,matchReply,questions,summarize} from '../domain/monitor.mjs';
import {preflight,quotaIsCurrent} from '../host/eligibility.mjs';

const hour=3600000;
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

  read(key,model){
    const row=this.db.query('SELECT data,dog_at,ciallo_at FROM probe_monitor WHERE account_key=? AND model=?').get(key,model);
    const data=row?JSON.parse(row.data):{samples:[],trend:[]};
    data.dogAt=row?.dog_at??null;
    data.cialloAt=row?.ciallo_at??null;
    const cutoff=Math.floor(this.engine.now()/hour)*hour-167*hour;
    data.trend=data.trend.filter(point=>point.at>=cutoff);
    return data;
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
    if(deep)plan.effort='high';
    if(!account || modelIssue(plan,account))return;
    return {plan,account,scope};
  }

  tick(){
    const settings=getSettings(this.db);
    for(const task of this.active.values())if(!this.current(task))task.controller.abort();
    if(!settings.monitorEnabled || !settings.enabled || this.active.size>=4)return;
    const now=this.engine.now(),dogDue=now-settings.monitorSeconds*1000,cialloDue=now-settings.cialloSeconds*1000;
    for(const row of this.db.query(`SELECT a.account_key,p.dog_at,p.ciallo_at,p.last_at
      FROM accounts a LEFT JOIN group_members m USING(account_key) LEFT JOIN monitor_groups g ON g.id=m.group_id
      LEFT JOIN probe_monitor p ON p.account_key=a.account_key AND p.model=coalesce(g.model,?)
      WHERE a.present=1 AND a.observed_on=1 AND (p.dog_at IS NULL OR p.dog_at<=? OR p.ciallo_at<=?)
      ORDER BY p.last_at,a.account_key`).all(settings.model,dogDue,cialloDue)){
      if(this.active.size>=4)break;
      const key=row.account_key;
      if(this.active.has(key))continue;
      const dog=row.dog_at==null || row.dog_at<=dogDue;
      const ciallo=row.dog_at!=null && row.ciallo_at!=null && row.ciallo_at<=cialloDue;
      if(row.last_at!=null && row.last_at>Math.max(row.dog_at??-1,row.ciallo_at??-1) && now-row.last_at<60000)continue;
      this.start(key,ciallo?'ciallo':'dog',true,dog);
    }
  }

  current(task){
    if(task.signal.aborted)return false;
    const next=this.plan(task.key,task.auto,task.kind==='deep');
    return next && next.scope===task.scope && next.plan.model===task.plan.model && next.plan.effort===task.plan.effort;
  }

  start(key,kind,auto=false,dogDue=false){
    if(typeof key!=='string' || !['dog','ciallo','deep','cancel'].includes(kind))throw Error('invalid_monitor');
    if(kind==='cancel'){this.active.get(key)?.controller.abort();return {ok:true};}
    const config=this.plan(key,auto,kind==='deep');
    if(!config || this.active.has(key) || this.active.size>=4){
      if(auto)return;
      throw Error('monitor_conflict');
    }
    const controller=new AbortController();
    const signal=AbortSignal.any([controller.signal,this.engine.controller.signal,AbortSignal.timeout(kind==='deep'?720000:180000)]);
    const task={...config,key,kind,signal,controller,auto,dogDue,progress:0};
    this.active.set(key,task);
    task.promise=Promise.resolve().then(()=>this.run(task)).catch(()=>{this.engine.lastError='monitor_failed';}).finally(()=>this.active.delete(key));
    return {ok:true};
  }

  async run(task){
    const {key,plan,account,signal,auto}=task,{engine,db}=this;
    const collision=auto && task.dogDue && task.kind==='ciallo';
    const data=this.read(key,plan.model);
    if(collision && data.dogSkipped)task.kind='dog';
    const {kind}=task;
    const deep=kind==='deep';
    const deck=deep?questions():[{kind,prompt:kind==='dog'?'叮咚鸡':'ciallo'}];
    const started=engine.now();
    if(auto)data.lastAt=started;
    let hits=0,valid=0,blocked=false;
    try{
      for(const item of deck){
        if(!this.current(task))break;
        const snapshot=await engine.host.eligibility(account,plan.model,{refresh:true});
        if(!this.current(task))break;
        if(preflight(snapshot) || snapshot.providerOn===false || !quotaIsCurrent(snapshot.quota,engine.statusByKey.get(key),engine.now()) || !withinCap(db,key,snapshot.quota)){blocked=true;break;}
        if(auto){
          if(task.dogDue || kind==='dog')data.dogAt=started;
          if(data.cialloAt==null || kind==='ciallo' || collision)data.cialloAt=started;
          if(task.dogDue)data.dogSkipped=kind==='ciallo';
        }
        const sent=engine.now();
        let reply;
        try{reply=await engine.host.runPinned(account,plan,item.prompt,deep?'只输出答案的 JSON 值，不要解释或使用 Markdown。':'',signal);}
        catch{reply={outcome:'unknown'};}
        if(!this.current(task))break;
        const at=engine.now();
        task.progress++;
        if(deep){
          if(reply?.outcome==='completed' && reply.text?.trim()){
            valid++;if(correct(reply.text,item.answer))hits++;
          }
        }else{
          const hit=matchReply(item.kind,reply);
          data.samples.unshift({kind:item.kind,at,ms:Math.max(0,at-sent),hit:hit===null?null:Number(hit)});
          data.samples.length=Math.min(200,data.samples.length);
          const bucket=Math.floor(at/hour)*hour;
          data.trend=data.trend.filter(point=>point.at!==bucket && point.at>bucket-168*hour);
          data.trend.push({at:bucket,score:summarize(data.samples).score});
        }
        if(['limit','model_unavailable'].includes(reply?.outcome) || ['unattributed_429','gateway_http_401','gateway_http_403'].includes(reply?.code)){
          blocked=true;break;
        }
      }
    }catch{blocked=true;}
    if(appState(db).worker_epoch!==engine.epoch || !getAccount(db,key)?.present)return;
    data.status=blocked?'blocked':task.progress<deck.length?'interrupted':'done';
    if(deep){
      const score=valid?Math.round(100*hits/valid):null;
      data.deep={at:engine.now(),hits,valid,score,grade:valid===20?grade(score):null};
    }
    const {dogAt,cialloAt,...record}=data;
    db.query(`INSERT INTO probe_monitor(account_key,model,last_at,score,data,dog_at,ciallo_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(account_key) DO UPDATE SET model=excluded.model,last_at=excluded.last_at,score=excluded.score,data=excluded.data,
        dog_at=excluded.dog_at,ciallo_at=excluded.ciallo_at`)
      .run(key,plan.model,data.lastAt??null,summarize(data.samples).score,JSON.stringify(record),dogAt,cialloAt);
  }
}
