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

export function sameAccountOrder(previous,accounts,query,sort,then,now){
  if(previous.length!==accounts.length)return false;
  for(let index=0;index<accounts.length;index++){
    const before=previous[index],after=accounts[index];
    if(before.accountKey!==after.accountKey || before.label!==after.label || before.groupId!==after.groupId || before.quality!==after.quality)return false;
    if(query && (before.user!==after.user || before.plan!==after.plan))return false;
    if(sort==='rest' && (before.restUntil!==after.restUntil || (before.restUntil>then)!==(after.restUntil>now)))return false;
    if(sort==='quota' && quotaOrder(before,after))return false;
    if(sort==='routing' && routingRank(before,false)!==routingRank(after,false))return false;
  }
  return true;
}

export function accountWindow(body,paint,pinned,discard){
  const table=body.closest('table');
  let entries=[],sizes,offsets,estimate,calibrated=false,printing=false;
  let start=-1,end=-1;
  const mounted=new Map();
  const spacers=[];
  function rebuild(){
    for(let index=0;index<entries.length;index++){
      const height=sizes[index] || (typeof entries[index]==='string'?estimate:44);
      offsets[index+1]=offsets[index]+height;
    }
  }
  function locate(position){
    let low=0,high=entries.length;
    while(low<high){
      const middle=(low+high)>>>1;
      if(offsets[middle+1]<=position)low=middle+1;
      else high=middle;
    }
    return low;
  }
  function gap(index,height){
    let row=spacers[index];
    if(!row){
      row=document.createElement('tr');row.className='qo-account-gap';
      row.setAttribute('aria-hidden','true');row.insertCell().colSpan=8;
      spacers.push(row);
    }
    row.style.height=height+'px';
    return row;
  }
  function draw(top,force=false){
    const margin=innerHeight/4;
    const from=offsets && !printing?locate(top-margin):0;
    const to=offsets && !printing?Math.min(entries.length,locate(top+innerHeight+margin)+1):entries.length;
    if(!force && start===from && end===to)return;
    start=from;end=to;
    const indices=[];
    for(let index=start;index<end;index++)indices.push(index);
    if(offsets){
      const extra=new Set();
      for(const [row,index] of mounted){
        if(!pinned(row))continue;
        for(let near=Math.max(0,index-1);near<=Math.min(entries.length-1,index+1);near++){
          if(near<start || near>=end)extra.add(near);
        }
      }
      if(extra.size){indices.push(...extra);indices.sort((left,right)=>left-right);}
    }
    const existing=new Map();
    for(const [row,index] of mounted)existing.set(entries[index],row);
    const rows=[];
    let cursor=0,gaps=0;
    for(const index of indices){
      if(index>cursor)rows.push(gap(gaps++,offsets[index]-offsets[cursor]));
      const entry=entries[index],row=existing.get(entry)??paint(entry);
      if(mounted.get(row)!==index)row.setAttribute('aria-rowindex',String(index+2));
      if(offsets && !mounted.has(row))observer.observe(row,{box:'border-box'});
      mounted.set(row,index);rows.push(row);cursor=index+1;
    }
    if(cursor<entries.length)rows.push(gap(gaps,offsets[entries.length]-offsets[cursor]));
    const retained=new Set(rows);
    for(const previous of [...body.rows])if(!retained.has(previous)){
      if(mounted.delete(previous)){observer.unobserve(previous);discard(previous);}
      previous.remove();
    }
    let next=body.firstElementChild;
    for(const row of rows){
      if(row===next)next=next.nextElementSibling;
      else if(row.parentNode===body && body.moveBefore)body.moveBefore(row,next);
      else body.insertBefore(row,next);
    }
  }
  function adjust(top,resize){
    const anchor=top+innerHeight>=offsets[entries.length]-1?entries.length:locate(top);
    const before=offsets[anchor];
    resize();rebuild();
    const delta=top>0?offsets[anchor]-before:0;
    draw(top+delta,true);
    if(delta)window.scrollBy({top:delta,behavior:'instant'});
  }
  const observer=new ResizeObserver(changes=>{
    if(!offsets || printing)return;
    let changed=false;
    const samples=[];
    for(const {target,borderBoxSize} of changes){
      const index=mounted.get(target),height=borderBoxSize[0]?.blockSize;
      if(index===undefined || !height || sizes[index]===height)continue;
      sizes[index]=height;
      if(!calibrated && typeof entries[index]==='string')samples.push(height);
      changed ||= height!==offsets[index+1]-offsets[index];
    }
    if(!changed)return;
    adjust(-body.getBoundingClientRect().top,()=>{
      if(samples.length){
        samples.sort((left,right)=>left-right);
        estimate=samples[samples.length>>1];calibrated=true;
      }
    });
  });
  function scroll(){
    if(offsets && body.getClientRects().length)draw(-body.getBoundingClientRect().top);
  }
  window.addEventListener('scroll',scroll,{passive:true});
  window.addEventListener('resize',()=>{
    if(!offsets || !body.getClientRects().length)return;
    adjust(-body.getBoundingClientRect().top,()=>{
      sizes.fill(0);calibrated=false;
      for(const row of mounted.keys())sizes[mounted.get(row)]=row.getBoundingClientRect().height;
      const sample=[...mounted.keys()].find(row=>row.hasAttribute('data-account'));
      if(sample)estimate=sizes[mounted.get(sample)];
    });
  });
  body.addEventListener('focusin',event=>{
    if(!offsets)return;
    const index=mounted.get(event.target.closest('tr'));
    if(index<=start || index>=end-1)draw(-body.getBoundingClientRect().top,true);
  });
  window.addEventListener('beforeprint',()=>{if(offsets){printing=true;draw(0,true);}});
  window.addEventListener('afterprint',()=>{printing=false;scroll();});
  return {
    set(items){
      const large=items.length>40;
      const nextSizes=large?new Float64Array(items.length):null;
      const positions=new Map();
      if(mounted.size)for(let index=0;index<items.length;index++)positions.set(items[index],index);
      if(large && sizes){
        for(let index=0;index<entries.length;index++){
          if(!sizes[index])continue;
          const next=positions.get(entries[index]);
          if(next!==undefined)nextSizes[next]=sizes[index];
        }
      }else if(large){
        estimate=innerWidth<650?360:innerWidth<=1210?190:110;
        calibrated=false;
      }
      for(const [row,index] of mounted){
        const next=positions.get(entries[index]);
        observer.unobserve(row);
        if(next===undefined){mounted.delete(row);discard(row);continue;}
        mounted.set(row,next);
        if(next!==index)row.setAttribute('aria-rowindex',String(next+2));
        paint(items[next],row);
      }
      entries=items;
      table.setAttribute('aria-rowcount',String(items.length+1));
      table.toggleAttribute('data-windowed',large);
      offsets=large?new Float64Array(items.length+1):null;
      sizes=nextSizes;
      if(large){
        rebuild();
        for(const row of mounted.keys())observer.observe(row,{box:'border-box'});
      }
      draw(large && window.scrollY?-body.getBoundingClientRect().top:0,true);
    },
    refresh(){for(const [row,index] of mounted)paint(entries[index],row);},
    scroll
  };
}
