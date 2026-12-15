const hour=3600000;
const windows={'5 小时':5*hour,'周额度':7*24*hour};
const pageSize=500;
const maxPages=4;
const lifetime=60000;

async function readLedger(read){
  const rowsByUser=new Map(),deadline=AbortSignal.timeout(5000);
  let oldest=Infinity,total;
  for(let page=0;page<maxPages;page++){
    const offset=page*pageSize;
    const data=await read(`/v1/magpie/usage/requests?period=30d&provider=codex&via=gateway&limit=${pageSize}&offset=${offset}`,{deadline});
    if(!Array.isArray(data.rows) || data.offset!==offset || !Number.isSafeInteger(data.total) || data.total<0 ||
      (total!==undefined && data.total!==total) || data.rows.length!==Math.min(pageSize,Math.max(0,data.total-offset)))throw Error('invalid_usage_page');
    total=data.total;
    for(const row of data.rows){
      const at=Date.parse(row.t);
      if(!Number.isFinite(at) || at>oldest)throw Error('invalid_usage_order');
      oldest=at;
      if(row.provider!=='codex' || typeof row.providerAccount!=='string' || !row.providerAccount || !Number.isInteger(row.status) || row.status<200 || row.status>=300)continue;
      const user=row.providerAccount.toLowerCase();
      if(!rowsByUser.has(user))rowsByUser.set(user,[]);
      rowsByUser.get(user).push({at,cost:row.priced===true && Number.isFinite(row.cost) && row.cost>=0?row.cost:null});
    }
    if(offset+data.rows.length>=total)return {rowsByUser,after:-Infinity};
  }
  return {rowsByUser,after:oldest};
}

export function quotaEstimates(read,now){
  let ledger,pending,nextRead=-Infinity;
  return function estimates(accounts,statusByKey){
    const result=new Map(),time=now(),counts=new Map(),targets=[];
    for(const account of accounts){
      const user=typeof account.user==='string'?account.user.toLowerCase():'';
      if(!user || account.provider!=='codex')continue;
      counts.set(user,(counts.get(user)??0)+1);
      const status=statusByKey.get(account.accountKey),report=status?.quota?.report;
      if(account.kind!=='oauth' || status?.login==='required' || !Number.isFinite(report?.readAt) || report.readAt>time || !Array.isArray(report.windows))continue;
      const eligible=report.windows.filter(({label,resetAt,used})=>Object.hasOwn(windows,label) && Number.isFinite(resetAt) && resetAt>time &&
        Number.isFinite(used) && used>0 && used<=100);
      if(eligible.length)targets.push({key:account.accountKey,user,readAt:report.readAt,eligible});
    }
    if(!targets.length)return result;
    if(!pending && time>=nextRead){
      nextRead=time+lifetime;
      pending=readLedger(read).then(value=>{ledger={...value,expiresAt:now()+lifetime};},()=>{ledger=null;}).finally(()=>{pending=null;});
    }
    if(!ledger || ledger.expiresAt<=time)return result;
    for(const {key,user,readAt,eligible} of targets){
      const rows=ledger.rowsByUser.get(user);
      if(counts.get(user)!==1 || !rows)continue;
      const estimates=eligible.flatMap(({label,resetAt,used})=>{
        const start=resetAt-windows[label];
        if(start<=ledger.after || eligible.filter(window=>window.label===label).length!==1)return [];
        let cost=0;
        for(const row of rows){
          if(row.at>readAt)continue;
          if(row.at<start)break;
          if(row.cost===null)return [];
          cost+=row.cost;
        }
        const usd=cost*100/used;
        return Number.isFinite(usd) && usd>0?[{label,resetAt,used,readAt,usd}]:[];
      });
      if(estimates.length)result.set(key,estimates);
    }
    return result;
  };
}
