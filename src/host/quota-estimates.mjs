const hour=3600000;
const windows={'5 小时':5*hour,'周额度':7*24*hour};
const pageSize=500;
const lifetime=60000;

async function readLedger(read,targets){
  const deadline=AbortSignal.timeout(15000);
  let start=Infinity;
  for(const entries of targets.values())for(const entry of entries)start=Math.min(start,entry.start);
  let oldest=Infinity,total,last;
  const started=performance.now();
  for(let page=0;!deadline.aborted && performance.now()-started<15000;page++){
    const offset=page*pageSize;
    const data=await read(`/v1/magpie/usage/requests?period=30d&provider=codex&via=through&limit=${pageSize}&offset=${offset}`,{deadline})
      .catch(error=>{if(!page)throw error;return null;});
    if(!data && page)break;
    if(!Array.isArray(data.rows) || data.offset!==offset || !Number.isSafeInteger(data.total) || data.total<0 ||
      data.rows.length!==Math.min(pageSize,Math.max(0,data.total-offset)))throw Error('invalid_usage_page');
    const overlap=data.total-(total??data.total);
    if(overlap<0 || overlap>=pageSize || (overlap && JSON.stringify(data.rows[overlap-1])!==JSON.stringify(last)))break;
    total=data.total;
    last=data.rows.at(-1);
    for(const row of data.rows.slice(overlap)){
      const at=Date.parse(row.t);
      if(!Number.isFinite(at) || at>oldest)throw Error('invalid_usage_order');
      oldest=at;
      if(row.provider!=='codex' || typeof row.providerAccount!=='string' || !row.providerAccount || !Number.isInteger(row.status) || row.status<200 || row.status>=300)continue;
      const entries=targets.get(row.providerAccount.toLowerCase());
      if(!entries)continue;
      for(const entry of entries){
        if(at<entry.start || at>entry.readAt)continue;
        if(row.priced!==true || !Number.isFinite(row.cost) || row.cost<0)entry.complete=false;
        else entry.cost+=row.cost;
      }
    }
    if(offset+data.rows.length>=total)return -Infinity;
    if(oldest<start)break;
  }
  return oldest;
}

function publish(targets,after){
  for(const entries of targets.values())for(const entry of entries){
    const {slot,start,readAt,used,cost,complete}=entry;
    if(!complete || start<=after || !cost)continue;
    const usd=cost*100/used;
    if(Number.isFinite(usd) && usd>0)slot.estimate={label:slot.label,resetAt:slot.resetAt,used,readAt,usd};
  }
}

export function quotaEstimates(read,now){
  const latest=new Map();
  let pending,nextRead=-Infinity;
  return function estimates(accounts,statusByKey){
    const result=new Map(),time=now(),counts=new Map(),targets=new Map();
    const present=new Set(accounts.map(account=>account.accountKey));
    for(const key of latest.keys())if(!present.has(key))latest.delete(key);
    for(const account of accounts){
      if(account.provider!=='codex' || typeof account.user!=='string')continue;
      const user=account.user.toLowerCase();
      counts.set(user,(counts.get(user)??0)+1);
    }
    for(const account of accounts){
      const key=account.accountKey,user=typeof account.user==='string'?account.user.toLowerCase():'';
      const status=statusByKey.get(key),report=status?.quota?.report;
      if(!user || account.provider!=='codex' || account.kind!=='oauth' || status?.login==='required'){
        latest.delete(key);
        continue;
      }
      if(counts.get(user)!==1 || !Number.isFinite(report?.readAt) || report.readAt>time || !Array.isArray(report.windows))continue;
      const plan=report.plan||account.plan||status.subscription?.plan;
      let cache=latest.get(key);
      if(!cache || cache.user!==user || cache.plan!==plan){
        cache={user,plan,slots:new Map()};
        latest.set(key,cache);
      }
      const amounts=[],entries=[];
      for(const [label,duration] of Object.entries(windows)){
        const matches=report.windows.filter(item=>item.label===label && Number.isFinite(item.resetAt));
        if(matches.length!==1)continue;
        const {resetAt,used}=matches[0];
        const start=resetAt-duration;
        if(!Number.isFinite(used) || used<=0 || used>100 || resetAt<=time || start>report.readAt){
          cache.slots.delete(label);
          continue;
        }
        let slot=cache.slots.get(label);
        if(!slot || slot.resetAt!==resetAt){
          slot={label,resetAt};
          cache.slots.set(label,slot);
        }
        if(slot.estimate && slot.estimate.readAt<=report.readAt)amounts.push(slot.estimate);
        entries.push({slot,start,used,readAt:report.readAt,cost:0,complete:true});
      }
      if(entries.length)targets.set(user,entries);
      if(amounts.length)result.set(key,amounts);
    }
    if(targets.size && !pending && time>=nextRead){
      nextRead=time+lifetime;
      pending=readLedger(read,targets).then(after=>publish(targets,after),()=>{}).finally(()=>{pending=null;});
    }
    return result;
  };
}
