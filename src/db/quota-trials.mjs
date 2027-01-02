import {createHash} from 'node:crypto';
import {withWrite} from './open.mjs';

const day=86400000;
const checkpoints=[10,25,50,75];
const methods=['current','delta','previous','median','similar'];
const metrics=['tokens','usd'];
const digest=value=>createHash('sha256').update(value).digest('hex');
const ascending=(left,right)=>left-right;
const midpoint=sorted=>{
  const middle=Math.floor(sorted.length/2);
  return sorted.length%2?sorted[middle]:(sorted[middle-1]+sorted[middle])/2;
};
const median=values=>midpoint(values.sort(ascending));

function predict(point,base,history){
  const result={};
  const similar=history.filter(item=>point.model && item.model===point.model && Math.abs(item.cache-point.cache)<=0.1+Number.EPSILON);
  for(const metric of metrics){
    const value=point[metric];
    const forecasts={current:metric==='tokens'?Math.round(value*100/point.used):value*100/point.used};
    if(point.used>base.used && value>base[metric])forecasts.delta=(value-base[metric])*100/(point.used-base.used);
    if(history.length)forecasts.previous=history[0][metric];
    if(history.length>=3)forecasts.median=median(history.map(item=>item[metric]));
    if(similar.length>=3)forecasts.similar=median(similar.map(item=>item[metric]));
    result[metric]=forecasts;
  }
  return result;
}

function rollingZero(previous,record,sample,planId){
  const duration=(sample.kind==='five'?5:168)*3600000;
  const tolerance=120000;
  const anchor=sample.resetAt-duration;
  if(!sample.complete || sample.readAt>=previous.reset_at || sample.resetAt<=previous.reset_at ||
    Math.abs(previous.reset_at-duration-previous.observed)>tolerance || anchor>sample.readAt ||
    anchor<(sample.used===0?sample.readAt:previous.observed)-tolerance)return false;
  const {plan,last,predictions}=record;
  return plan===planId && last?.used===0 && last.tokens===0 && last.usd===0 && !predictions.length;
}

function observe(db,sample){
  const {key,kind,resetAt,readAt,used,plan,complete}=sample;
  const id=digest(key);
  const boundary=db.query('SELECT used_at FROM reset_boundaries WHERE account_key=?').get(key);
  if(boundary && readAt<=boundary.used_at){
    db.query("INSERT OR IGNORE INTO quota_trials(subject,kind,reset_at,observed,state,data) VALUES(?,?,?,?,'reset','{}')")
      .run(id,kind,resetAt,boundary.used_at);
    return;
  }
  const previous=db.query('SELECT rowid,* FROM quota_trials WHERE subject=? AND kind=? AND observed<=? ORDER BY observed DESC LIMIT 1').get(id,kind,readAt);
  if(previous && readAt<=previous.observed)return;
  let same=previous?.reset_at===resetAt;
  if(same && previous.state!=='open')return;
  if(!same && db.query(`SELECT 1 FROM quota_trials WHERE subject=? AND kind=? AND
    (reset_at=? OR (? BETWEEN json_extract(data,'$.rollingStart') AND reset_at))`).get(id,kind,resetAt,resetAt))return;
  const planId=digest(plan??'');
  const priorRecord=previous && (same || resetAt<previous.reset_at || previous.state==='open')?JSON.parse(previous.data):null;
  if(resetAt>=priorRecord?.rollingStart && resetAt<previous.reset_at)return;
  if(previous?.state==='open' && !same && rollingZero(previous,priorRecord,sample,planId)){
    priorRecord.rollingStart??=previous.reset_at;
    db.query('UPDATE quota_trials SET reset_at=? WHERE rowid=?').run(resetAt,previous.rowid);
    same=true;
  }
  if(previous?.state==='open' && !same){
    db.query('UPDATE quota_trials SET state=? WHERE rowid=?').run(readAt<previous.reset_at?'reset':'incomplete',previous.rowid);
  }
  const record=same?priorRecord:{plan:planId,predictions:[]};
  const prior=record.last;
  let state='open';
  if(!complete || !Number.isSafeInteger(sample.tokens) || !Number.isFinite(sample.usd))state='missing';
  else if(used===0 && (sample.tokens!==0 || sample.usd!==0))state='unmatched';
  else if(record.plan!==planId)state='plan_changed';
  else if(prior && used<prior.used)state='reset';
  else if(prior && (sample.tokens<prior.tokens || sample.usd<prior.usd))state='missing';
  else if(prior && used>prior.used && sample.tokens===prior.tokens)state='unmatched';
  else if(used>0 && (!sample.tokens || !sample.usd))state='unmatched';
  if(state==='open'){
    const {tokens,usd,input,output,cacheRead,cacheWrite}=sample;
    const point={used,readAt,tokens,usd,input,output,cacheRead,cacheWrite,
      cache:tokens?(cacheRead+cacheWrite)/tokens:0,model:sample.model?digest(sample.model):null};
    record.base??=point;
    if(used>0)record.deltaBase??=point;
    record.last=point;
    if(used===100)state=record.base.used===0?'complete':'partial';
    else{
      const threshold=checkpoints.filter(value=>value<=used && value>(prior?.used??0)).at(-1);
      if(threshold){
        const history=db.query(`SELECT data FROM quota_trials WHERE subject=? AND kind=? AND state='complete'
          AND reset_at<=? AND json_extract(data,'$.plan')=? ORDER BY observed DESC LIMIT 7`)
          .all(id,kind,readAt,record.plan).map(item=>JSON.parse(item.data).last);
        record.predictions.push({threshold,point,values:predict(point,record.deltaBase,history)});
      }
    }
  }
  db.query(`INSERT INTO quota_trials(subject,kind,reset_at,observed,state,data) VALUES(?,?,?,?,?,?)
    ON CONFLICT(subject,kind,reset_at) DO UPDATE SET observed=excluded.observed,state=excluded.state,data=excluded.data`)
    .run(id,kind,resetAt,readAt,state,JSON.stringify(record));
}

export function recordTrials(db,samples,now){
  withWrite(db,()=>{
    for(const sample of samples)observe(db,sample);
    db.query("UPDATE quota_trials SET state='incomplete' WHERE state='open' AND reset_at<=?").run(now);
    db.query('DELETE FROM quota_trials WHERE observed<?').run(now-90*day);
  });
}

export function resetTrials(db,key,now){
  db.query("UPDATE quota_trials SET state='reset',observed=max(observed,?) WHERE subject=? AND state='open'").run(now,digest(key));
}

function summary(errors){
  if(!errors.length)return null;
  errors.sort(ascending);
  return {count:errors.length,mean:errors.reduce((sum,error)=>sum+error,0)/errors.length,
    median:midpoint(errors),p90:errors[Math.ceil(errors.length*0.9)-1]};
}

function pairedStats(errors,baseline){
  let wins=0,losses=0;
  for(const [index,error] of errors.entries()){
    if(error<baseline[index])wins++;
    if(error>baseline[index])losses++;
  }
  const count=wins+losses,ties=errors.length-count;
  if(!count)return {wins,losses,ties,winRate:null,winRate95:null,enoughSamples:false};
  const winRate=wins/count,critical=1.96,squared=critical**2;
  const center=(wins+squared/2)/(count+squared);
  const radius=critical*Math.sqrt(wins*losses/count+squared/4)/(count+squared);
  return {wins,losses,ties,winRate,winRate95:[Math.max(0,center-radius),Math.min(1,center+radius)],enoughSamples:count>=30};
}

export function trialReport(db,now){
  const report={reference:'local_gateway_only',externalUsageVerified:false,unit:'percent',retentionDays:90,windows:{}};
  for(const kind of ['five','week']){
    const cycles={},groups=new Map();
    for(const row of db.query('SELECT state,reset_at,data FROM quota_trials WHERE kind=? AND observed BETWEEN ? AND ?').iterate(kind,now-90*day,now)){
      const state=row.state==='open' && row.reset_at<=now?'incomplete':row.state;
      cycles[state]=(cycles[state]??0)+1;
      if(state!=='complete')continue;
      const {last,predictions}=JSON.parse(row.data);
      for(const {threshold,values} of predictions){
        for(const metric of metrics)for(const method of methods){
          const value=values[metric][method];
          if(!Number.isFinite(value))continue;
          const key=[threshold,metric,method].join(':');
          if(!groups.has(key))groups.set(key,{threshold,metric,method,errors:[],baseline:[]});
          const group=groups.get(key);
          const error=prediction=>Math.abs(prediction-last[metric])*100/last[metric];
          group.errors.push(error(value));
          if(method!=='current')group.baseline.push(error(values[metric].current));
        }
      }
    }
    const scores=Array.from(groups.values(),({errors,baseline,...group})=>{
      const paired=baseline.length?pairedStats(errors,baseline):null;
      const absolutePercentageError=summary(errors);
      return {...group,paired,absolutePercentageError,currentOnSameCycles:group.method==='current'?{...absolutePercentageError}:summary(baseline)};
    });
    report.windows[kind]={cycles,scores,status:scores.length?'local_only':'insufficient_data'};
  }
  return report;
}
