const collator=new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'});
const nameOrder=(left,right)=>Number(!/^\d/.test(left.label))-Number(!/^\d/.test(right.label)) || collator.compare(left.label,right.label) || left.accountKey.localeCompare(right.accountKey);

function remaining(window){
  if(window?.state==='unlimited')return 101;
  if(window?.state==='full')return 0;
  return Number.isFinite(window?.used)?Math.max(0,100-window.used):-1;
}

function quotaOrder(left,right){
  const leftWeek=remaining(left.quota?.week),rightWeek=remaining(right.quota?.week);
  const rank=value=>value<0?0:value===0?1:2;
  const weekRank=rank(rightWeek)-rank(leftWeek);
  if(weekRank || leftWeek<=0)return weekRank;
  return remaining(right.quota?.five)-remaining(left.quota?.five) || rightWeek-leftWeek;
}

function routingRank(account,reverse){
  if(account.quality==='degraded')return reverse?0:2;
  if(account.quality!=='healthy')return 3;
  const {five,week,month}=account.quota??{};
  if(account.holds?.includes('quota') || [five,week,month].some(period=>remaining(period)===0))return 1;
  return reverse?2:0;
}

export function listedAccounts(accounts,query,sort,reverse,now=Date.now()){
  const needle=query.trim().toLowerCase();
  const visible=accounts.filter(account=>!needle || [account.label,account.user,account.plan]
    .some(value=>value?.toLowerCase().includes(needle)));
  const direction=reverse?-1:1;
  return visible.sort((left,right)=>{
    if(sort==='quota')return direction*(quotaOrder(left,right) || nameOrder(left,right));
    if(sort==='quality'){
      const rank=account=>account.quality==='healthy'?0:account.quality==='degraded'?2:1;
      return direction*(rank(left)-rank(right)) || nameOrder(left,right);
    }
    if(sort==='routing'){
      return routingRank(left,reverse)-routingRank(right,reverse) || nameOrder(left,right);
    }
    if(sort==='rest'){
      const end=account=>account.restUntil>now?account.restUntil:null;
      const leftEnd=end(left),rightEnd=end(right);
      if(leftEnd===null || rightEnd===null)return Number(leftEnd===null)-Number(rightEnd===null) || nameOrder(left,right);
      return direction*(leftEnd-rightEnd) || nameOrder(left,right);
    }
    return direction*nameOrder(left,right);
  });
}
