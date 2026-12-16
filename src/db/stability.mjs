import {defaults} from '../domain/settings.mjs';

const day=86400000;
export const readCap=(db,key)=>db.query('SELECT * FROM stability_caps WHERE account_key=?').get(key);

export function setCap(db,key,cap,now){
  if(!Number.isInteger(cap) || cap<1 || cap>100)throw Error('invalid_usage_cap');
  if(!db.query('SELECT 1 FROM accounts WHERE account_key=? AND present=1').get(key))throw Error('account_unavailable');
  db.query(`INSERT INTO stability_caps VALUES (?,?,'manual',?,NULL,'manual') ON CONFLICT(account_key) DO UPDATE SET
    cap=excluded.cap,source='manual',manual_at=excluded.manual_at,reason='manual'`).run(key,cap,now);
  return readCap(db,key);
}

export function noteExposure(db,key,quota,now){
  const end=quota?.five?.resetAt;
  if(!(end>now))return;
  db.query(`INSERT INTO stability_exposure VALUES (?,?,?,1) ON CONFLICT(account_key,window_end)
    DO UPDATE SET last_at=excluded.last_at,requests=requests+1`).run(key,end,now);
}

export function noteStability(db,key,quota,outcome,context,started,finished,{autoUsageCap=true,usageCapDecreaseWindows=defaults.usageCapDecreaseWindows,usageCapIncreaseWindows=defaults.usageCapIncreaseWindows}=defaults){
  const five=quota?.five;
  const readAt=quota?.report?.readAt;
  const usable=Number.isFinite(five?.used) && five.resetAt>started && readAt<=started && started-readAt<=60000;
  const exposure=usable?db.query('SELECT requests,last_at FROM stability_exposure WHERE account_key=? AND window_end=?').get(key,five.resetAt):null;
  db.query('INSERT OR REPLACE INTO stability_samples VALUES (?,?,?,?,?,?)').run(key,finished,usable?five.resetAt:null,usable?five.used:null,outcome,
    JSON.stringify({...context,started,readAt:readAt??null,requests:exposure?.last_at<=started?exposure.requests:null}));
  const cutoff=finished-30*day;
  db.query('DELETE FROM stability_samples WHERE account_key=? AND observed_at<?').run(key,cutoff);
  db.query('DELETE FROM stability_exposure WHERE account_key=? AND window_end<?').run(key,cutoff);
  if(!autoUsageCap || !usable || !['healthy','recovered'].includes(outcome) || !exposure || exposure.last_at>started)return;
  const current=readCap(db,key);
  if(current?.adjusted_window===five.resetAt || started<=(current?.manual_at??0))return;
  const samples=db.query(`SELECT observed_at,window_end,used,outcome,context_json FROM stability_samples
    WHERE account_key=? AND observed_at>? AND window_end IS NOT NULL ORDER BY observed_at`).iterate(key,Math.max(cutoff,current?.manual_at??0));
  if(outcome==='healthy' && current?.source==='auto' && current.cap<100 && Number.isInteger(context.load)){
    const clean=new Map();
    const failed=new Set();
    for(const sample of samples){
      const detail=JSON.parse(sample.context_json);
      if(detail.started<=current.manual_at)continue;
      if(['first_failure','failure'].includes(sample.outcome))failed.add(sample.window_end);
      if(sample.outcome==='healthy' && detail.requests>=3 && detail.load===context.load && detail.model===context.model &&
        sample.used>=current.cap-2 && sample.used<=current.cap+5)clean.set(sample.window_end,sample);
    }
    let count=0,support=0,maximum=0;
    for(const {window_end,observed_at,used} of clean.values()){
      if(window_end>=started || failed.has(window_end))continue;
      count++;support+=2**(-(finished-observed_at)/(14*day));maximum=Math.max(maximum,used);
    }
    const cap=Math.min(current.cap+1,Math.floor(maximum));
    if(count>=usageCapIncreaseWindows && support>=usageCapIncreaseWindows*4/5 && cap>current.cap){
      db.query("UPDATE stability_caps SET cap=?,adjusted_window=?,reason='stable_exposure' WHERE account_key=?").run(cap,five.resetAt,key);
    }
    return;
  }
  if(outcome!=='recovered')return;
  const byWindow=new Map();
  for(const sample of samples){
    const detail=JSON.parse(sample.context_json);
    if(detail.started<=(current?.manual_at??0))continue;
    if(sample.outcome==='first_failure')byWindow.set(sample.window_end,{sample,detail,recovered:false});
    if(sample.outcome==='recovered'){
      const incident=byWindow.get(sample.window_end);
      if(incident && sample.observed_at-incident.sample.observed_at<=15*60000)incident.recovered=true;
    }
  }
  const latest=byWindow.get(five.resetAt);
  if(!latest?.recovered || !latest.detail.requests)return;
  let count=0,support=0,minimum=Infinity;
  for(const {sample,detail,recovered} of byWindow.values()){
    if(!recovered || !detail.requests || !Number.isInteger(detail.load) || detail.load!==latest.detail.load ||
      detail.model!==latest.detail.model || !(Math.abs(sample.used-latest.sample.used)<=5))continue;
    count++;support+=2**(-(finished-sample.observed_at)/(14*day));minimum=Math.min(minimum,sample.used);
  }
  if(count<usageCapDecreaseWindows || support<usageCapDecreaseWindows*2/3)return;
  const cap=Math.max(1,Math.floor(minimum-2));
  if(cap>=(current?.cap??100))return;
  db.query(`INSERT INTO stability_caps VALUES (?,?,'auto',0,?,'recurrent_recovery') ON CONFLICT(account_key) DO UPDATE SET
    cap=excluded.cap,source='auto',adjusted_window=excluded.adjusted_window,reason=excluded.reason`).run(key,cap,five.resetAt);
}
