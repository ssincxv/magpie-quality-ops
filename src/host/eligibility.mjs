import { headerState } from './ticket-setup.mjs';

const names = {five:['5h','5 hours'],week:['7d','7 days','weekly','week']};
const unknownWindow = () => ({state:'unknown', used:null, resetAt:null});

function displayWindow(window,monthly) {
  if (typeof window?.name !== 'string' || !window.name.trim()) return null;
  const name = window.name.trim().slice(0,80);
  if (window.lane === 'image' || /^(image generation|图像生成)$/i.test(name)) return null;
  const days = /^(\d+) days?$/i.exec(name);
  let label = days ? `${days[1]} 天` : name;
  if (names.five.includes(name.toLowerCase())) label = '5 小时';
  if (names.week.includes(name.toLowerCase())) label = '周额度';
  if (window.unlimited) return {label, text:'无限'};
  if (window.text) return typeof window.display === 'string' && window.display.trim() ? {label, text:window.display.trim().slice(0,100)} : null;
  if (!Number.isFinite(window.used) || window.used < 0) return null;
  const resetAt=Date.parse(window.resetsAt);
  const timed=(label==='5 小时' || label==='周额度' || monthly && label==='30 天') && !window.aside && !window.lane && !window.pool && Number.isFinite(resetAt);
  return {label, used:window.used,...(timed?{resetAt}:{})};
}

function displayResets(resets) {
  if(resets==null)return {count:0,until:null,each:[]};
  if(resets.byWindow || !Number.isSafeInteger(resets.count) || resets.count<0)return null;
  if(resets.count===0)return {count:0,until:null,each:[]};
  const until=Date.parse(resets.until);
  const each=Array.isArray(resets.each) ? resets.each.map(item=>{
    const itemUntil=Date.parse(item?.until);
    return Number.isFinite(itemUntil)?itemUntil:null;
  }):[];
  const dated=each.filter(Number.isFinite);
  return {count:resets.count,until:Number.isFinite(until)?until:dated.length?Math.min(...dated):null,each};
}

export function readQuota(cards, account, now, quotaSince = null) {
  const user=typeof account?.user==='string' && account.user.toLowerCase();
  let matched;
  if(user && Array.isArray(cards?.data))for(const card of cards.data){
    if(card?.provider!==account.provider || card?.from || typeof card?.user!=='string' || card.user.toLowerCase()!==user)continue;
    if(matched)return readQuotaCard(null,account,now);
    matched=card;
  }
  return readQuotaCard(matched,account,now,quotaSince);
}

export function readQuotaCard(card,account,now,quotaSince=null){
  const unknown = {five:unknownWindow(),week:unknownWindow()};
  if(!card)return unknown;
  try{return parseQuota(card,account,now,quotaSince,unknown);}
  catch(error){
    if(error instanceof TypeError || error instanceof RangeError)return unknown;
    throw error;
  }
}

function parseQuota(card,account,now,quotaSince,unknown){
  const readAt = Date.parse(card.readAt ?? card.asOf);
  if (card.error || card.readError || !Number.isFinite(readAt) || readAt > now || !Array.isArray(card.windows)) return unknown;
  if(card.windows.some(window=>typeof window?.name!=='string' || !window.name.trim()))return unknown;
  const report = {readAt};
  const resetInfo=account.provider==='codex' && account.kind==='oauth' && displayResets(card.resets);
  if(resetInfo)report.resets=resetInfo;
  if(typeof card.plan==='string' && card.plan.trim())report.plan=card.plan.trim();
  if(account.provider==='codex' && account.kind==='oauth' && card.kind==='subscription' && report.plan && report.plan.toLowerCase()!=='free' &&
    typeof card.until==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(card.until)){
    const until=Date.parse(card.until);
    if(Number.isFinite(until))report.paidUntil=until;
  }
  const primaryWindows=card.windows.filter(window=>!window?.aside && !window?.lane && !window?.pool);
  const weeklyOnly=primaryWindows.length>0 && primaryWindows.every(window=>names.week.includes(window?.name?.trim().toLowerCase()));
  
  const nativeFreeMonth=[account.plan,card.plan].some(value=>String(value??'').trim().toLowerCase()==='free') &&
    !primaryWindows.some(win=>!win.text && [...names.five,...names.week].includes(win.name.trim().toLowerCase())) &&
    primaryWindows.some(win=>win.name.trim().toLowerCase()==='30 days' && !win.text);
  report.windows=card.windows.map(window=>displayWindow(window,nativeFreeMonth)).filter(Boolean);
  const five=weeklyOnly || nativeFreeMonth ? {state:'not_applicable',used:null,resetAt:null} : unknown.five;
  function readWindow(accepted) {
    let found;
    for(const window of primaryWindows){
      if(window.text || !accepted.includes(window.name.trim().toLowerCase()))continue;
      if(found)return unknownWindow();
      found=window;
    }
    if(!found)return unknownWindow();
    const {unlimited,used,resetsAt} = found;
    if (quotaSince !== null && readAt <= quotaSince && (unlimited || used < 100)) return unknownWindow();
    if (unlimited) return {state:'unlimited', used:null, resetAt:null};
    if (!Number.isFinite(used) || used < 0) return unknownWindow();
    const reset = Date.parse(resetsAt);
    if (Number.isFinite(reset) && reset <= now) return unknownWindow();
    return {state:used >= 100 ? 'full' : 'ok', used, resetAt:Number.isFinite(reset) ? reset : null};
  }
  const quota={five:weeklyOnly || nativeFreeMonth?five:readWindow(names.five),week:readWindow(names.week),report,...(nativeFreeMonth?{month:readWindow(['30 days'])}:{})};
  if(now-readAt<=60000)return quota;
  const stale={...unknown,five,report,...(nativeFreeMonth?{month:unknownWindow()}:{})};
  if(requiredWindows(quota).some(window=>window.state==='full'))stale.lastKnownFull=true;
  return stale;
}

export function requiredWindowKeys(quota) {
  if(quota.month)return ['month'];
  return quota.five.state==='not_applicable'?['week']:['five','week'];
}

export const requiredWindows=quota=>requiredWindowKeys(quota).map(key=>quota[key]);

export function compatibleQuota(previous,report){
  if(!previous || !report || previous.readAt!==report.readAt)return true;
  if(previous.resets && report.resets && previous.resets.count!==report.resets.count)return false;
  if(!previous.windows || !report.windows)return previous.windows===report.windows;
  return previous.windows.length===report.windows.length && previous.windows.every((before,index)=>{
    const after=report.windows[index];
    return before.label===after.label && before.resetAt===after.resetAt && before.text===after.text &&
      (before.used===after.used || Number.isFinite(before.used) && Number.isFinite(after.used) && after.used>before.used);
  });
}

export function quotaIsCurrent(quota,status,now){
  if(!compatibleQuota(status?.quota?.report,quota.report))return false;
  const readAt=quota.report?.readAt;
  if(Number.isFinite(status?.quotaReadAt) && !(readAt>=status.quotaReadAt))return false;
  if(Number.isFinite(readAt) && (readAt>now || now-readAt>60000))return false;
  return requiredWindows(quota).every(window=>!Number.isFinite(window.resetAt) || window.resetAt>now);
}

export function readHostStatus(payload, account, model, now) {
  const unknown = {login:'unknown', cooldown:'unknown', until:null, providerOn:null};
  const rows = payload?.providers;
  if (!Array.isArray(rows)) return unknown;
  const providers = rows.filter(row => row.id === account.provider && row.account?.agent === 'codex');
  if (providers.length !== 1 || !account.user || account.kind !== 'oauth') return unknown;
  const provider = providers[0];
  const user = account.user.toLowerCase();
  const matches = (provider.account.logins ?? []).filter(login => login.agent === 'codex' && login.user?.toLowerCase() === user);
  if (matches.length !== 1) return unknown;
  const rests = provider.accountRests?.[user] ?? [];
  const limits = rests.filter(rest => rest.status === 429 && (!rest.model || rest.model === model));
  const unbounded = limits.some(rest => !Number.isFinite(Date.parse(rest.until)));
  const activeUntil = Math.max(0,...limits.map(rest => Date.parse(rest.until)).filter(Number.isFinite));
  const ticketHeaderConfigured = headerState(provider.replyHeaders);
  const spent=limits.some(rest=>rest.why==='quota' && Date.parse(rest.until)>now);
  return {login:matches[0].lapsed ? 'required' : 'ok', ...(spent?{quotaDenied:true}:{}),cooldown:unbounded || activeUntil > now ? 'active' : 'clear',
    until:activeUntil > now ? activeUntil : null, providerOn:typeof provider.off === 'boolean' ? !provider.off : null,ticketHeaderConfigured};
}

export function preflight(snapshot, {manual=false,html=false,restUntil=null,now=Date.now()} = {}) {
  if (snapshot.login === 'required') return 'login_required';
  if (snapshot.cooldown === 'active') return 'known_429';
  if (snapshot.quota.month?.state === 'full') return 'quota_month_full';
  if (snapshot.quota.five.state === 'full') return 'quota5h_full';
  if (snapshot.quota.week.state === 'full') return 'quota_week_full';
  if (snapshot.login !== 'ok' || snapshot.cooldown !== 'clear') return 'host_state_unknown';
  if (requiredWindows(snapshot.quota).some(window => !['ok','unlimited'].includes(window.state))) return 'quota_unknown';
  if (!manual && !html && restUntil > now) return 'resting';
  return null;
}
