import {t, localized, locale} from './i18n.js';
import { api } from './api.js';
import {openMonitor,scoreBadge} from './monitor.js';
import { create,qualityBadge,quotaLine } from './appearance.js';
import { invoke,localStamp,names,notify,qualitySchedule,evidenceText } from './view.js';

import { playRefresh } from './refresh-v2.js';
import {bindResetMotion,paintResetStack} from './reset-motion.js';
import { accountWindow,listedAccounts,sameAccountOrder } from './account-list.js';
import { groupActions } from './group-actions.js';

const singleStateLabels=localized({observation:'观察期',degraded:'降智',import:'待首检',pending:'待检测'});
const holdLabels=localized({quality:'质量隔离',baseline:'门票基线待核实',limit:'限流保护',quota:'额度保护'});

function paintSubscriptionTerm(node,now){
  const until=Number(node.dataset.paidUntil);
  const remaining=until-now;
  let duration=t("本期已结束");
  if(remaining>=86400000)duration=t("剩 {0} 天", Math.ceil(remaining/86400000));
  else if(remaining>0)duration=t("剩 {0} 小时", Math.ceil(remaining/3600000));
  const stamp=localStamp(until);
  const text=t("{0} 到期 · {1}", stamp.date, duration);
  if(node.textContent!==text)node.textContent=text;
  const title=t("当前订阅周期截止于 {0} {1}", stamp.date, stamp.time);
  if(node.title!==title)node.title=title;
}

function syncSubscriptionTerm(metrics,account){
  let node=metrics.querySelector('[data-paid-until]');
  if(!account.plan || account.plan.trim().toLowerCase()==='free' || !Number.isFinite(account.paidUntil)){
    node?.remove();return;
  }
  if(!node){node=create('time','qo-subscription-term');metrics.prepend(node);}
  node.dateTime=new Date(account.paidUntil).toISOString();
  node.dataset.paidUntil=String(account.paidUntil);
  paintSubscriptionTerm(node,Date.now());
}

function restDuration(minutes){
  const hours=Math.floor(minutes/60),extra=minutes%60;
  const days=Math.floor(hours/24),dayHours=hours%24;
  if(days)return t("{0} 天{1}{2}", days, dayHours?t(" {0} 小时", dayHours):'', extra?t(" {0} 分钟", extra):'');
  return hours?t("{0} 小时{1}", hours, extra?t(" {0} 分钟", extra):''):t("{0} 分钟", minutes);
}

function paintImportCooldown(node,now){
  const remaining=Number(node.dataset.importReadyAt)-now;
  node.toggleAttribute('hidden',remaining<=0);
  if(remaining>0){
    const text=t("新账号冷却剩余 {0}", restDuration(Math.ceil(remaining/60000)));
    if(node.textContent!==text)node.textContent=text;
  }
}

function paintRestTime(node,now){
  const until=Number(node.dataset.restUntil);
  const [remainingText,elapsedText]=node.children;
  const since=Number(node.dataset.restSince);
  const active=until>now;
  node.toggleAttribute('data-resting',active);
  elapsedText.toggleAttribute('hidden',!active);
  if(!active){
    const label=Object.hasOwn(node.dataset,'restDisabled')?t("静置已关闭"):t("未静置");
    if(remainingText.textContent!==label)remainingText.textContent=label;
    return;
  }
  const remaining=until-now;
  const duration=remaining<60000?t("不足 1 分钟"):` ${restDuration(Math.ceil(remaining/60000))}`;
  const elapsed=Math.max(0,now-since);
  const elapsedLabel=!Number.isFinite(since)?t("静置开始时间未知"):elapsed<60000?t("已静置不足 1 分钟"):t("已静置 {0}", restDuration(Math.floor(elapsed/60000)));
  const text=t("自动检测剩余{0}", duration);
  if(remainingText.textContent!==text)remainingText.textContent=text;
  if(elapsedText.textContent!==elapsedLabel)elapsedText.textContent=elapsedLabel;
}

function paintHtmlCountdown(node,now){
  const remaining=Number(node.dataset.nextHtmlAt)-now;
  const state=node.dataset.htmlState;
  const text='html：'+(state==='running'?t("检测中"):state==='queued'?t("排队中"):remaining<=0?t("等待调度"):
    remaining<60000?t("不足1分钟"):restDuration(Math.ceil(remaining/60000)).replaceAll(' ',''));
  if(node.textContent!==text)node.textContent=text;
}

function cycleLabel(account,settings){
  if(account.observation){
    const state={queued:t("排队中"),running:t("检测中")}[account.qualityRunState];
    return t("观察期 · ")+(state??(t("已失败 ")+account.observation.failures+t(" 个时段")));
  }
  const failures=account.qualityFailures;
  const stage=failures?t("连续降智 {0} 次{1}", failures, settings.restEnabled?t(" · 第 {0} 档", Math.min(4,failures)):''):'';
  const waiting={login:t("等待重新登录"),quota:t("等待额度恢复"),limit:t("等待限流解除")}[account.qualityBlocker];
  const phase=account.importPending && !failures && !account.qualityPhase?t("首次检测"):
    {healthy:t("满血巡检"),retry:t("无法判断 · 待复测"),pending:t("待完整检测")}[account.qualityPhase];
  const state={running:t("检测中"),queued:t("排队中")}[account.qualityRunState];
  const text=[stage,state||waiting||phase].filter(Boolean).join(' · ');
  return text || t("常规巡检");
}

function paintQuotaCountdown(node,now){
  const remaining=Number(node.dataset.quotaResetAt)-now;
  const text=remaining<=0?'':remaining<60000?t("不足1分钟"):restDuration(Math.floor(remaining/60000)).replaceAll(' ','');
  if(node.textContent!==text)node.textContent=text;
  node.toggleAttribute('hidden',!text);
  const estimate=node.nextElementSibling;
  if(estimate?.classList.contains('qo-quota-estimate'))estimate.toggleAttribute('hidden',!text);
}

function updateQuotaCountdowns(values,now){
  let visible=false;
  for(const node of values.querySelectorAll('[data-quota-reset-at]')){
    paintQuotaCountdown(node,now);
    visible ||= !node.hidden;
  }
  values.toggleAttribute('data-refresh-countdowns',visible);
}

const quotaCost=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',currencyDisplay:'narrowSymbol',maximumFractionDigits:2});
const largeQuotaCost=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',currencyDisplay:'narrowSymbol',notation:'compact',maximumFractionDigits:1});

function quotaLabel(label){
  const days=label.match(/^(\d+) 天$/);
  return days?t('{0} 天',days[1]):t(label);
}

function tokenAmount(tokens,unit){
  const yi=unit==='yi';
  const scale=yi?1e8:tokens>=1e9?1e9:1e6;
  const suffix=yi?(locale()==='en'?' × 100M':t('亿')):scale===1e9?'B':'M';
  const amount=tokens/scale;
  return (amount<0.01?'<0.01':String(Number(amount.toFixed(2))))+suffix;
}

function drawWindows(values,quota,estimates,tokenUnit) {
  values.replaceChildren();
  const addLine=(label,window)=>{
    const line=quotaLine(quotaLabel(label),window.used);
    if(Number.isFinite(window.resetAt)){
      const countdown=create('small','qo-quota-countdown');countdown.dataset.quotaResetAt=String(window.resetAt);
      countdown.title=t("距离本窗口额度刷新");
      line.append(countdown);
      const estimate=window.used>0 && estimates.find(item=>item.label===label && item.resetAt===window.resetAt &&
        item.used>0 && item.readAt<=quota.report?.readAt && Number.isFinite(item.usd) && item.usd>0);
      if(estimate){
        const format=estimate.usd>=1000?largeQuotaCost:quotaCost;
        const text=estimate.usd<0.01?'<$0.01':t("约{0}", format.format(estimate.usd));
        const amount=create('small','qo-quota-estimate',text);
        const details=[t("额度用到 100% 的预计总费用（美元）：按本机 Magpie 记录的费用与额度比例推算，不是账单或实际剩余额度。"),
          t("仅统计本机网关的计价请求。其他设备或渠道的用量可能使估算偏低。")];
        if(estimate.used<5){
          amount.classList.add('qo-low-confidence');
          details.push(t("低可信度：估算时用量不足 5%，百分比取整可能放大误差。"));
        }
        if(estimate.readAt<quota.report.readAt || estimate.used!==window.used){
          details.push(t("沿用本窗口上次有效估算，当时已用 {0}%。",estimate.used));
        }
        const stamp=localStamp(estimate.readAt);
        const source=t("估算依据的额度读数时间为 {0} {1}",stamp.date,stamp.time);
        details.push(source);
        amount.title=details.join(' ');
        if(Number.isSafeInteger(estimate.tokens) && estimate.tokens>0){
          const token=create('span','qo-token-estimate',tokenAmount(estimate.tokens,tokenUnit));
          amount.append(token);
          amount.title+=' '+t('预计满额 {0} Token，按本机输入、输出和缓存用量推算。',estimate.tokens.toLocaleString('en-US'));
        }
        amount.setAttribute('aria-label',t("预计总费用 {0} 美元", text)+' · '+amount.title);
        line.append(amount);
      }
    }
    values.append(line);
  };
  const windows=quota?.report?.windows?.filter(window=>!/^(图像生成|image generation)$/i.test(window.label)) ?? [];
  if(windows.length){
    const order=label=>label==='5 小时'?0:label==='周额度'?1:2;
    windows.sort((left,right)=>order(left.label)-order(right.label));
    for(const window of windows){
      if(Number.isFinite(window.used))addLine(window.label,window);
      else values.append(create('div','qo-muted',`${quotaLabel(window.label)} ${t(window.text)}`));
    }
  }else{
    for(const [period,title] of [['five','5 小时'],['week','周额度']]){
      const window=quota?.[period];
      if(window?.state==='not_applicable')continue;
      if(Number.isFinite(window?.used))addLine(title,window);
      else values.append(create('div','qo-muted',`${t(title)} ${window?.state==='unlimited' ? t("无限"):t("待查询")}`));
    }
  }
  updateQuotaCountdowns(values,Date.now());
}

function paintResetExpiry(node,now){
  const remaining=Number(node.dataset.resetUntil)-now;
  const text=remaining<=0?t("重置卡已到期"):remaining>=86400000?t("重置卡剩 {0} 天到期", Math.floor(remaining/86400000))
    :remaining>=3600000?t("重置卡剩 {0} 小时到期", Math.floor(remaining/3600000))
    :remaining>=60000?t("重置卡剩 {0} 分钟到期", Math.floor(remaining/60000)):t("重置卡不足 1 分钟到期");
  if(node.textContent!==text)node.textContent=text;
}

function availableResetCards(resets,now){
  if(!resets)return null;
  const dates=(resets.each??[]).filter(Number.isFinite);
  const expired=dates.length ? dates.filter(date=>date<=now).length : Number.isFinite(resets.until) && resets.until<=now ? resets.count:0;
  const count=Math.max(0,resets.count-expired);
  const upcoming=[...dates,resets.until].filter(date=>Number.isFinite(date) && date>now);
  return {count,until:upcoming.length?Math.min(...upcoming):null,expired:resets.count>0 && count===0};
}

function syncResetExpiry(node,resets,pending,signedOut,oauth,now){
  delete node.dataset.resetUntil;
  const message=!oauth?'':pending==='reset'?t("正在刷新重置卡…"):signedOut?t("重新登录后可查询")
    :!resets?t("重置卡待查询"):resets.expired?t("重置卡已到期"):resets.count===0?'':resets.until===null?t("到期时间未知"):null;
  node.hidden=message==='';
  if(message!==null){node.textContent=message;return;}
  node.dataset.resetUntil=String(resets.until);
  paintResetExpiry(node,now);
}

function sameValues(left,right){
  if(left===right)return true;
  if(!left || !right || typeof left!=='object' || typeof right!=='object' || Array.isArray(left)!==Array.isArray(right))return false;
  const keys=Object.keys(left);
  return keys.length===Object.keys(right).length && keys.every(key=>sameValues(left[key],right[key]));
}

function sameAccount(before,after){
  const keys=Object.keys(before);
  if(keys.length!==Object.keys(after).length)return false;
  for(const key of keys){
    if(key==='lastSpeed' || key==='activity')continue;
    if(key==='concurrency'){
      if(before.concurrency?.limit!==after.concurrency?.limit || before.concurrency?.override!==after.concurrency?.override)return false;
    }else if(!sameValues(before[key],after[key]))return false;
  }
  return true;
}

function syncSpeed(metrics,speed){
  let node=metrics.querySelector('.qo-model-activity');
  if(!speed){node?.remove();return;}
  if(!node){
    node=create('span','qo-model-activity');
    metrics.insertBefore(node,metrics.querySelector('[data-gateway-load]'));
  }
  const text=`TPS：${speed.model} · ${speed.tps} TPS`;
  if(node.textContent!==text)node.textContent=text;
  const stamp=localStamp(speed.at);
  node.title=t("上次有效测速：{0} {1}。TPS 为每秒输出 token 数。",stamp.date,stamp.time);
}

export function accountPanel(view,refresh,openHistory,run,waitAction,gallery) {
  const root=document.querySelector('#qo-accounts'),body=root.querySelector('[data-accounts]');
  const pendingQuota=new Map();
  const pendingManualRuns=new Set();
  const pendingRouting=new Set();
  const quotaMessages=new Map();
  const resetDialog=root.querySelector('[data-reset-dialog]');
  const resetSubmit=resetDialog.querySelector('[data-reset-submit]');
  const resetCancel=resetDialog.querySelector('[data-reset-cancel]');
  const seatEditors=new Set();
  const loadCells=new Map();
  const rendered=new WeakMap();
  const positions=new Map();
  let source=[],orderedAt=0,context;
  const viewport=accountWindow(body,paintRow,row=>row.contains(document.activeElement) || seatEditors.has(row.dataset.account) ||
    pendingQuota.has(row.dataset.account) || resetMotion && row.querySelector('[data-reset-motion]'),row=>{
    if(row.hasAttribute('data-account'))loadCells.delete(row.dataset.account);
    else groupChecks.delete(row.querySelector('input'));
  });
  let readings={};
  function paintLoad(node,used,maximum){
    const text=t("网关并发 {0} / ", used??'—');
    if(node.firstChild.data===text)return;
    node.firstChild.data=text;
    node.title=t("Magpie 网关当前占用 {0}，账号上限 {1}；与质量检测并发分开统计", used??t("待查询"), maximum);
  }
  function showLoad(snapshot){
    readings=snapshot;
    for(const [key,{node,maximum}] of loadCells)paintLoad(node,snapshot[key],maximum);
  }
  let deferredRows=false,resetMotion=null,resetTargets=[],usingReset=false;
  function flushRows(){
    if(deferredRows)setTimeout(()=>{if(deferredRows)render();},0);
  }
  function editAccountLimit(button,account,maximum,usageCap=false){
    const key=account.accountKey,initial=usageCap?account.usageCap.percent:account.concurrency?.override??null;
    const label=usageCap?t("5 小时用量上限"):t("网关并发上限");
    const field=create('input','qo-seat-limit qo-seat-limit-input');
    field.inputMode='numeric';field.value=initial??'';field.placeholder=usageCap?'':t("继承");
    field.title=usageCap?t("输入 1～100 的整数，Enter 保存，Esc 取消。"):t("网关并发上限：0 表示不限，留空继承，最大 {0}。Esc 取消。", maximum);
    field.setAttribute('aria-label',`${account.label} ${label}`);
    seatEditors.add(key);
    const pill=button.closest('.qo-seat-load');
    const previousWidth=button.getBoundingClientRect().width;
    const previousPillWidth=pill?.getBoundingClientRect().width;
    if(previousWidth)field.style.inlineSize=`${previousWidth}px`;
    if(previousPillWidth)pill.style.inlineSize=`${previousPillWidth}px`;
    button.replaceWith(field);field.focus({preventScroll:true});field.select();
    let cancelled=false,restoreFocus=false;
    field.onkeydown=event=>{
      if(event.isComposing || !['Enter','Escape'].includes(event.key))return;
      event.preventDefault();cancelled=event.key==='Escape';restoreFocus=true;field.blur();
    };
    field.onblur=async()=>{
      field.onblur=null;
      const raw=field.value.trim(),limit=raw===''?null:Number(raw);
      try{
        if(cancelled)return;
        if(usageCap && (!/^\d+$/.test(raw) || limit<1 || limit>100)){
          notify(t("5 小时用量上限请输入 1～100 的整数。"));return;
        }
        if(!usageCap && raw && (!/^\d+$/.test(raw) || !Number.isSafeInteger(limit) || limit>maximum)){
          notify(t("网关并发请输入 0 至 {0} 的整数，或留空继承。", maximum));return;
        }
        if(limit===initial)return;
        field.readOnly=true;field.setAttribute('aria-busy','true');
        const result=await api.write(`accounts/${key}/${usageCap?'usage-cap':'concurrency'}`,'PUT',usageCap?{cap:limit}:{limit});
        const current=view.data.accounts.find(row=>row.accountKey===key);
        const property=usageCap?'usageCap':'concurrency';
        const value=usageCap?{percent:result.cap,source:result.source,reason:result.reason}:result;
        if(current)current[property]=value;
        account[property]=value;
        const saved=usageCap?`${result.cap}%`:result.limit===0?t("不限"):result.limit??t("待确认");
        if(usageCap)button.title=t("{0} · 点击修改 5 小时用量上限",t("手动"));
        button.textContent=saved;button.setAttribute('aria-label',`${account.label} ${label}：${saved}`);
        void refresh().catch(()=>{});
      }catch(error){notify(error.message);}
      finally{
        const keepFocus=restoreFocus && document.activeElement===document.body;
        field.replaceWith(button);if(pill)pill.style.removeProperty('inline-size');if(keepFocus)button.focus({preventScroll:true});
        seatEditors.delete(key);flushRows();
      }
    };
  }
  function syncPlan(badge,account){
    badge.textContent=account.plan || t("未知");
    badge.title=account.plan?t("供应商订阅：{0}", account.plan):t("供应商未返回订阅档位");
    const plan=account.detection;
    if(!plan)return;
    const source={global:'全局默认配置',group:'分组默认配置',globalPlan:'全局套餐配置',groupPlan:'分组套餐配置'};
    const quota=account.quota;
    const windows=quota?.month?'30 天':quota?.five?.state==='not_applicable'?'每周':quota?.five && quota.week?'5 小时和每周':'未知';
    badge.title=[badge.title,plan.planPending && t('套餐待复核'),plan.issue && names[plan.issue],
      t('检测模型')+' · '+(plan.model??'—'),t('推理强度')+' · '+(plan.effort??'—'),
      t('配置来源')+' · '+t(source[plan.profileSource]),t('额度类型')+' · '+t(windows),
      plan.previousPlan && t('上次套餐')+' · '+plan.previousPlan].filter(Boolean).join(String.fromCharCode(10));
  }
  function syncQuota(cell,account) {
    const pending=pendingQuota.get(account.accountKey),busy=!!pending;
    for(const button of cell.querySelectorAll('[data-refresh-quota],[data-refresh-reset]')){
      button.disabled=!view.data.online;
      button.setAttribute('aria-busy',String(button.dataset.refreshReset!==undefined?pending==='reset':pending==='quota'));
      button.setAttribute('aria-disabled',String(button.disabled || busy));
    }
    const signedOut=account.login==='required';
    const values=cell.querySelector('.qo-quota-values');
    drawWindows(values,signedOut?null:account.quota,account.quotaEstimates??[],view.data.settings.tokenUnit);
    syncResetControls(cell,account,Date.now());
    const status=cell.querySelector('.qo-quota-status');
    status.textContent=busy?t("正在查询…"):signedOut?t("此账号需要在 Magpie 重新登录"):quotaMessages.get(account.accountKey)??'';
  }
  function syncResetControls(cell,account,now){
    const pending=pendingQuota.get(account.accountKey),signedOut=account.login==='required';
    const resetInfo=cell.querySelector('.qo-reset-info');
    const resets=signedOut?null:availableResetCards(account.resetCredits,now);
    syncResetExpiry(resetInfo,resets,pending,signedOut,account.kind==='oauth',now);
    const resetButton=cell.querySelector('[data-use-reset]');
    const count=resets?.count??0;
    resetButton.disabled=!!pending || usingReset || !view.data.online || count===0;
    paintResetStack(resetButton,count);
    const badge=resetButton.querySelector('.qo-reset-count');badge.hidden=!count;badge.textContent=count?String(count):'';
    if(count)resetButton.setAttribute('aria-description',t("{0} 张重置卡", count));
    else resetButton.removeAttribute('aria-description');
  }
  function eligibleReset(account,now){
    return account?.kind==='oauth' && account.login!=='required' && !pendingQuota.has(account.accountKey) && availableResetCards(account.resetCredits,now)?.count>0;
  }
  const selected=new Set();
  body.addEventListener('click',event=>{
    if(event.defaultPrevented || event.button!==0 || event.target.closest('button,input,label,select,textarea,a,[contenteditable],[role="button"]'))return;
    const row=event.target.closest('tr[data-account]');
    if(!row || !body.contains(row))return;
    const selection=window.getSelection();
    if(selection && !selection.isCollapsed && selection.containsNode(row,true))return;
    row.querySelector('.qo-cell-check input').click();
  });
  const groupChecks=new Map();
  const collapsed=new Set();
  let runningQuality=null;
  const search=root.querySelector('[data-account-search]');
  const filters=document.querySelectorAll('#quality-ops-plugin [data-quality-filter]');
  let qualityFilter='';
  for(const button of filters)button.onclick=()=>{
    qualityFilter=button.dataset.qualityFilter;
    render();
    window.scrollTo(0,0);
  };
  const move=root.querySelector('[data-move-selected]'),mobileSort=root.querySelector('[data-mobile-sort]');
  const actions=groupActions(root,view,refresh,keys=>{for(const key of keys)selected.delete(key);render();},keys=>{if(!resetMotion)confirmReset(keys);});
  function confirmReset(keys){
    if(usingReset || resetDialog.open || view.page!=='accounts' || view.detail || !view.data.online)return false;
    const picked=new Set(keys);
    const candidates=view.data.accounts.filter(account=>picked.has(account.accountKey));
    const now=Date.now();
    resetTargets=candidates.filter(account=>eligibleReset(account,now));
    if(!resetTargets.length){notify(t("所选账号没有可用的重置目标。"));return false;}
    const skipped=candidates.length-resetTargets.length;
    resetDialog.querySelector('[data-reset-summary]').textContent=t("将为以下 {0} 个账号各尝试使用 1 张重置卡。Magpie 优先使用最早到期的一张。操作不可撤回。{1}", resetTargets.length, skipped?t(" 已排除 {0} 个当前不可重置的账号。", skipped):'');
    resetDialog.querySelector('[data-reset-accounts]').replaceChildren(...resetTargets.map(account=>create('li','',account.label)));
    resetDialog.showModal();resetCancel.focus({preventScroll:true});return true;
  }
  resetCancel.onclick=()=>resetDialog.close();
  resetDialog.onclose=()=>{
    if(usingReset || resetDialog.open)return;
    resetTargets=[];
    void resetMotion?.rewind();
  };
  resetSubmit.onclick=invoke(async()=>{
    if(usingReset)return;
    usingReset=true;resetDialog.close();resetMotion?.finish();render();
    const results=[];
    try{
      for(const account of resetTargets){
        const current=view.data.accounts.find(row=>row.accountKey===account.accountKey);
        if(!eligibleReset(current,Date.now())){
          results.push(t("{0}：当前没有可用的重置卡，未使用重置卡。", account.label));continue;
        }
        try{
          const result=await api.write(`accounts/${account.accountKey}/reset`,'POST',{confirmed:true});
          results.push(`${account.label}：${result.refreshed?t("已使用重置卡"):t("已使用重置卡，额度待读取")}`);
        }catch(error){results.push(`${account.label}：${error.message}`);}
      }
      await refresh().catch(()=>{});
      notify(results.join('\n'));
    }finally{usingReset=false;resetTargets=[];render();}
  });
  let sort='',reverse=false,matchCount=0;
  const selectedKeys=()=>[...selected];
  const detectionKeys=()=>view.data.accounts.filter(account=>account.kind!=='key' && selected.has(account.accountKey)).map(account=>account.accountKey);
  const detectionScope=(groupId)=>view.data.groups?.find(group=>group.id===groupId)??{
    enabled:view.data.settings.ungroupedEnabled,probe:view.data.settings.probe,candy:view.data.settings.candy,fingerprint:view.data.settings.fingerprint};
  search.oninput=()=>render();
  mobileSort.onchange=()=>{reverse=mobileSort.value.startsWith('-');sort=mobileSort.value.replace(/^-/,'');render();};
  for(const button of root.querySelectorAll('[data-account-sort]'))button.onclick=()=>{
    reverse=sort===button.dataset.accountSort?!reverse:false;sort=button.dataset.accountSort;render();
  };
  const startQuality=invoke(async()=>{
    const keys=detectionKeys();
    if(runningQuality || !keys.length || !view.data.online)return;
    runningQuality={running:0,queued:keys.length};syncSelection();
    try{await run('batch','quality',undefined,keys,report=>{runningQuality=report;syncSelection();});}
    finally{runningQuality=null;syncSelection();}
  });
  for(const button of root.querySelectorAll('[data-run]'))button.onclick=button.dataset.run==='quality'?startQuality:invoke(()=>run('batch','html',undefined,detectionKeys()));
  move.onclick=event=>actions.move(event,selectedKeys());
  const detailText=(row)=>{
    if(row.hostReserve)return '';
    if(row.owner==='uncertain') return t("调度待核对");
    if(row.importPending || row.observation)return '';
    if(row.outsideAccountHours)return t("非账号启用时段");
    if(row.observedOn===false && row.quality==='healthy'){
      const reasons=row.holds.filter(reason=>!['limit','quota'].includes(reason));
      if(reasons.length)return t("满血 · {0}", reasons.map(reason=>holdLabels[reason]).filter(Boolean).join('、'));
      if(row.routing && ['queued','prepared','sent','refused','conflict'].includes(row.routing.status))
        return names[row.routing.reason]??names[row.routing.status];
      if(row.login==='required')return t("满血 · 需要重新登录");
    }
    if(row.manual==='manual_on' && row.holds.length) return t("手动启用");
    if(row.manual==='manual_off' && !row.holds.length) return t("手动禁用");
    if(row.observedOn===false && row.owner==='external' && !row.holds.length)return t("外部禁用 · 满血后可恢复");
    return '';
  };
  function syncGroup(box,keys){
    let count=0;
    if(selected.size)for(const key of keys)if(selected.has(key))count++;
    box.checked=keys.length>0 && count===keys.length;box.indeterminate=count>0 && !box.checked;
  }
  function syncSelection(picks=true){
    const {accounts,groups=[]}=view.data;
    const picked=selected.size;
    if(picks){
      for(const row of body.querySelectorAll('[data-account]'))row.querySelector('.qo-cell-check input').checked=selected.has(row.dataset.account);
      for(const [box,keys] of groupChecks)syncGroup(box,keys);
    }
    const last=view.data.lastScheduled;
    const lastTime=last?localStamp(last.finished_at).time:t("暂无");
    const label=root.querySelector('[data-selected]');
    const summary=t("共 {0} 个账号{1} · 批量操作已选 {2} 个 · 上次质量检测 {3} · {4}", accounts.length, (qualityFilter || search.value)?t(" · 匹配 {0} 个", matchCount):'', picked, lastTime, qualitySchedule(view.data));
    if(label.textContent!==summary)label.textContent=summary;
    const canDetect=picked>0 && accounts.some(account=>account.kind!=='key' && selected.has(account.accountKey));
    const hasMethods=canDetect && accounts.some(account=>{
      const scope=account.detection??detectionScope(account.groupId);
      return account.kind!=='key' && selected.has(account.accountKey) && (scope.probe || scope.candy || scope.fingerprint);
    });
    for(const button of root.querySelectorAll('[data-run]')){
      const quality=button.dataset.run==='quality';
      const disabled=!canDetect || !view.data.online || quality && (!hasMethods || !!runningQuality);
      if(button.disabled!==disabled)button.disabled=disabled;
      if(quality){
        const label=button.querySelector('[data-quality-run-label]');
        const text=runningQuality?t("执行 {0} · 排队 {1}", runningQuality.running, runningQuality.queued):t("降智检测");
        if(label.textContent!==text)label.textContent=text;
      }
    }
    if(move.hidden!==!groups.length)move.hidden=!groups.length;
    if(move.disabled!==!picked)move.disabled=!picked;
  }
  function syncManualButton(button,account){
    const mode=button.dataset.manualRun;
    const busy=pendingManualRuns.has(`${mode}:${account.accountKey}`) || !!account.activeManualModes?.includes(mode);
    button.disabled=busy || account.outsideAccountHours || !view.data.online;
    button.setAttribute('aria-busy',String(busy));
  }
  function syncVisibleManualButtons(key){
    const accounts=new Map(view.data.accounts.map(account=>[account.accountKey,account]));
    const selector=key===undefined?'[data-account]':`[data-account="${CSS.escape(key)}"]`;
    for(const row of body.querySelectorAll(selector)){
      const account=accounts.get(row.dataset.account);
      if(account)for(const button of row.querySelectorAll('[data-manual-run]'))syncManualButton(button,account);
    }
  }
  function render(reorder=true){
    if(seatEditors.size || resetMotion || pendingQuota.size){deferredRows=true;syncVisibleManualButtons();return;}
    deferredRows=false;
    if(!view.data.online)readings={};
    const {accounts,settings,groups=[],configRev,online,capabilities}=view.data;
    const now=Date.now(),query=search.value.trim();
    const next=JSON.stringify([configRev,online,settings.language,settings.timeZone,capabilities?.accountConcurrencyMax,gallery.thumbnailRevision,usingReset,groups.map(group=>[group.id,group.name])]);
    if(!reorder && context===next && sameAccountOrder(source,accounts,query,sort,orderedAt,now)){
      source=accounts;
      viewport.refresh();
      syncSelection(false);
      updateCountdowns(now);
      return;
    }
    context=next;orderedAt=now;source=accounts;
    positions.clear();
    const members=new Map(),keys=new Map();
    for(const group of groups){members.set(group.id,[]);keys.set(group.id,[]);}
    members.set(null,[]);keys.set(null,[]);
    for(let index=0;index<accounts.length;index++){
      const account=accounts[index];
      positions.set(account.accountKey,index);
      keys.get(account.groupId??null)?.push(account.accountKey);
    }
    for(const key of selected)if(!positions.has(key))selected.delete(key);
    const listed=listedAccounts(accounts,query,sort,reverse,now);
    const qualityOf=account=>['healthy','degraded'].includes(account.quality)?account.quality:'pending';
    const counts={healthy:0,degraded:0,pending:0};
    matchCount=0;
    for(const account of listed){
      const quality=qualityOf(account);counts[quality]++;
      if(qualityFilter && qualityFilter!==quality)continue;
      matchCount++;
      members.get(account.groupId??null)?.push(account.accountKey);
    }
    for(const button of filters){
      const state=button.dataset.qualityFilter;
      button.setAttribute('aria-pressed',String(state===qualityFilter));
      button.querySelector('b').textContent=state?counts[state]:listed.length;
    }
    mobileSort.value=(reverse?'-':'')+(sort || 'name');
    for(const button of root.querySelectorAll('[data-account-sort]')){
      const active=button.dataset.accountSort===sort;
      const descending=sort==='quota' || sort==='routing' ? !reverse : reverse;
      button.querySelector('span').textContent=active?(descending?' ↓':' ↑'):' ↕';
      button.closest('th').setAttribute('aria-sort',active?(descending?'descending':'ascending'):'none');
    }
    const entries=[];
    for(const group of [...groups,{id:null,name:t("未分组")}]){
      const matched=members.get(group.id);
      if(!matched.length && (!group.id || query || qualityFilter))continue;
      if(groups.length){
        const expanded=!!query || !collapsed.has(group.id);
        entries.push({group,expanded,count:matched.length,keys:keys.get(group.id)});
        if(!expanded)continue;
      }
      for(const key of matched)entries.push(key);
    }
    if(!matchCount)entries.push({empty:true});
    viewport.set(entries);
    syncSelection();
    updateCountdowns(now);
  }
  function paintRow(entry,row){
    if(typeof entry!=='string')return row??groupRow(entry);
    const account=source[positions.get(entry)],state=rendered.get(row);
    if(state?.context===context && sameAccount(state.account,account)){
      if(!sameValues(state.speed,account.lastSpeed)){
        syncSpeed(row.querySelector('.qo-seat-metrics'),account.lastSpeed);
        state.speed=account.lastSpeed;
      }
      return row;
    }
    row??=create('tr');
    const active=document.activeElement;
    const cell=row.contains(active)?active.closest('td,th'):null;
    const index=cell?.cellIndex,controls='button,input';
    const position=cell?[...cell.querySelectorAll(controls)].indexOf(active):-1;
    accountRow(account,row);
    rendered.set(row,{context,account,speed:account.lastSpeed});
    if(position>=0 && !active.isConnected)row.cells[index]?.querySelectorAll(controls)[position]?.focus({preventScroll:true});
    return row;
  }
  function accountRow(account,row){
      const {settings}=view.data;
      const key=account.accountKey;row.dataset.account=key;
      row.toggleAttribute('data-routing-off',account.observedOn===false);
      const directEnable=(account.importPending || account.quality==='healthy') && account.observedOn===false && !account.observation && !account.holds.length;
      const writeRouting=async()=>{
        if(pendingRouting.has(key))return;
        pendingRouting.add(key);
        toggle.disabled=true;
        try{
          const result=await api.write(`accounts/${key}/routing`,'POST',{enabled:!account.observedOn,expectedIntentRev:account.intentRev});
          await waitAction(result.actionId);
        }finally{pendingRouting.delete(key);}
      };
      row.oncontextmenu=event=>{
        const keys=selected.has(key)?selectedKeys():[key];
        const enable=directEnable && view.data.online && keys.length===1 ? async()=>{
          try{await writeRouting()}finally{await refresh()}
        }:null;
        actions.move(event,keys,enable);
      };
      const pick=create('td','qo-cell-check'),label=create('label','qo-check cursor-interaction'),box=create('input');box.type='checkbox';box.checked=selected.has(key);
      box.setAttribute('aria-label',t("选择 {0} 用于批量检测", account.label));
      box.onchange=()=>{if(box.checked)selected.add(key);else selected.delete(key);syncSelection();};label.append(box);pick.append(label);
      const plan=create('span','qo-account-plan');syncPlan(plan,account);
      const name=create('th','qo-cell-name qo-account-name'),heading=create('div','qo-account-identity'),details=create('div','qo-account-main');
      const open=create('button','qo-account-link cursor-interaction',account.label);open.dataset.openAccount='';open.title=account.label;open.onclick=invoke(()=>openHistory(key));
      const metrics=create('div','qo-seat-metrics');
      syncSubscriptionTerm(metrics,account);
      syncSpeed(metrics,account.lastSpeed);
      const {used=null,limit=null}=account.concurrency??{};
      const maximum=limit===0?t("不限"):limit??t("待确认");
      const usage=create('span','qo-seat-load');
      usage.dataset.gatewayLoad='';
      usage.append(document.createTextNode(''));
      loadCells.set(key,{node:usage,maximum});
      paintLoad(usage,Object.hasOwn(readings,key)?readings[key]:used,maximum);
      const concurrencyMax=view.data.capabilities?.accountConcurrencyMax;
      if(concurrencyMax){
        const limitButton=create('button','qo-seat-limit',String(maximum));limitButton.type='button';
        limitButton.disabled=!view.data.online;
        limitButton.setAttribute('aria-label',t("{0} 网关并发上限：{1}", account.label, maximum));
        limitButton.onclick=()=>editAccountLimit(limitButton,account,concurrencyMax);usage.append(limitButton);
      }else usage.append(String(maximum));
      metrics.append(usage);
      if(account.usageCap && account.quota?.five?.state!=='not_applicable'){
        const cap=account.usageCap;
        const usedPercent=account.quota?.five?.used;
        const usageText=Number.isFinite(usedPercent)?`${usedPercent}%`:t("未知");
        const limit=create('span','qo-seat-load',t("5 小时 {0} / ", usageText));
        const button=create('button','qo-seat-limit',`${cap.percent}%`);
        button.type='button';
        button.setAttribute('aria-label',t("{0} 5 小时用量上限：{1}%", account.label, cap.percent));
        button.title=t("{0} · 点击修改 5 小时用量上限", {default:t("默认"),manual:t("手动"),auto:t("旧版上限")}[cap.source]);
        button.onclick=()=>editAccountLimit(button,account,100,true);
        limit.append(button);metrics.append(limit);
      }
      if(account.kind==='oauth'){
        const warm=create('label','qo-check cursor-interaction'),toggle=create('input');
        toggle.type='checkbox';toggle.checked=!!account.warmup;toggle.dataset.warmup='';
        toggle.setAttribute('aria-label',t("预热 {0}",account.label));
        const {warmFive,warmWeek}=view.data.settings;
        const periods=[warmFive && t('5 小时'),warmWeek && t('每周')].filter(Boolean);
        warm.title=periods.join(' · ') || t('预热已暂停');
        const status=!periods.length?t('预热已暂停'):account.warmupResult==='failed'?t('预热失败'):t('预热');
        warm.append(toggle,document.createTextNode(toggle.checked?status:t('预热')));
        toggle.onchange=invoke(async()=>{
          toggle.disabled=true;
          try{
            await api.write(`accounts/${key}/warmup`,'PUT',{enabled:toggle.checked});
            await refresh();
          }catch(error){toggle.checked=!!account.warmup;throw error;}
          finally{toggle.disabled=false;}
        });
        metrics.append(warm);
      }
      details.append(open,metrics);heading.append(plan,details);name.append(heading);
      const quota=row.querySelector('.qo-cell-quota')??create('td','qo-cell-quota');
      const quotaControls=create('div','qo-quota-controls'),values=create('div','qo-quota-values qo-quota-readout');
      const query=create('button','qo-button qo-icon-refresh');query.type='button';query.dataset.refreshQuota=key;
      const quotaStatus=create('small','qo-quota-status');quotaStatus.setAttribute('role','status');
      query.title=t("查询 {0} 的额度", account.label);query.setAttribute('aria-label',query.title);
      const glyph=create('span','qo-refresh-glyph');glyph.setAttribute('aria-hidden','true');query.append(glyph);
      const checkQuota=(button,kind)=>invoke(async()=>{
        if(pendingQuota.has(key))return;
        playRefresh(button);
        pendingQuota.set(key,kind);syncQuota(quota,account);
        const requested=view.data;
        try {
          const result=await api.write(`accounts/${key}/quota`,'POST',{});
          const current=view.data.accounts.find(row=>row.accountKey===key);
          const incoming=result.quota?.report?.readAt,visible=current?.quota?.report?.readAt;
          if(current && (requested===view.data || Number.isFinite(visible) && incoming>visible)){
            view.quotaRevision=(view.quotaRevision??0)+1;
            current.quota=result.quota;current.resetCredits=result.resetCredits;current.login=result.login;
            current.plan=result.plan;current.paidUntil=result.paidUntil;
          }
          const known=result.quota?.report?.windows.length || [result.quota?.five,result.quota?.week,result.quota?.month].some(window=>['ok','full','unlimited'].includes(window?.state));
          if(result.login==='required')quotaMessages.delete(key);
          else quotaMessages.set(key,kind==='reset' ? (result.resetRead?t("重置卡已刷新"):t("暂未读到重置卡数据")) : known ? t("查询完成") : t("Magpie 暂无有效额度读数"));
        } catch(error){
          quotaMessages.set(key,error.message || t("额度查询失败，请重试"));
        } finally {
          pendingQuota.delete(key);
          const cell=body.querySelector(`[data-account="${CSS.escape(key)}"] .qo-cell-quota`);
          const current=view.data.accounts.find(item=>item.accountKey===key);
          if(cell && current){
            const row=cell.closest('tr');
            syncPlan(row.querySelector('.qo-account-plan'),current);
            syncSubscriptionTerm(row.querySelector('.qo-seat-metrics'),current);
            syncQuota(cell,current);
          }
          if(sort==='quota' || sort==='routing' || search.value.trim())render();
          else flushRows();
        }
      });
      query.onclick=checkQuota(query,'quota');
      const resetButton=create('button','qo-button qo-use-reset',t("使用重置卡"));
      const stack=create('span','qo-reset-stack');stack.setAttribute('aria-hidden','true');
      const countBadge=create('span','qo-reset-count');countBadge.setAttribute('aria-hidden','true');
      resetButton.prepend(stack);resetButton.append(countBadge);
      resetButton.type='button';resetButton.dataset.useReset='';
      bindResetMotion(resetButton,{
        target:open,
        claim:motion=>{if(resetMotion || resetDialog.open || usingReset)return false;resetMotion=motion;return true;},
        release:motion=>{if(resetMotion===motion){resetMotion=null;flushRows();}},
        confirm:()=>confirmReset([key]),
      });
      const resetRefresh=create('button','qo-button qo-icon-refresh');resetRefresh.type='button';resetRefresh.dataset.refreshReset=key;
      resetRefresh.title=t("刷新重置卡");resetRefresh.setAttribute('aria-label',t("刷新 {0} 的重置卡", account.label));
      const resetGlyph=create('span','qo-refresh-glyph');resetGlyph.setAttribute('aria-hidden','true');resetRefresh.append(resetGlyph);
      resetRefresh.onclick=checkQuota(resetRefresh,'reset');
      const resetRow=create('div','qo-reset-row');
      resetRow.hidden=resetRefresh.hidden=account.kind!=='oauth';
      resetRow.append(create('span','qo-reset-info'),resetButton);
      quotaControls.append(query,values,resetRefresh,resetRow);
      quota.replaceChildren(quotaControls,quotaStatus);
      syncQuota(quota,account);
      const quality=row.querySelector('.qo-cell-quality')??create('td','qo-cell-quality');
      const qualityControl=quality.firstElementChild??create('div','qo-quality-control');
      const badge=qualityBadge(account.quality,account.beforeQuality);
      if(account.kind==='oauth'){
        const monitor=qualityControl.querySelector('[data-monitor]')??create('button','qo-monitor-link');
        monitor.type='button';monitor.dataset.monitor=key;
        monitor.title=t('探针观察')+' · '+(account.monitorScore==null?t('暂无评分'):t('{0} 分',account.monitorScore));
        monitor.setAttribute('aria-label',account.label+' · '+badge.alt+' · '+monitor.title);
        if(monitor.firstElementChild)monitor.firstElementChild.replaceWith(badge);else monitor.append(badge);
        scoreBadge(monitor,account.monitorScore);
        monitor.onclick=()=>openMonitor(account,refresh);
        if(!monitor.parentNode)qualityControl.replaceChildren(monitor);
      }else qualityControl.replaceChildren(badge);
      if(!qualityControl.parentNode)quality.append(qualityControl);
      const route=row.querySelector('.qo-cell-route')??create('td','qo-cell-route');
      const control=route.firstElementChild??create('div','qo-route-control');
      const action=control.firstElementChild??create('span','qo-route-action');
      const toggle=action.firstElementChild??create('button','qo-route-toggle cursor-interaction');
      toggle.dataset.routeToggle='';toggle.setAttribute('role','switch');toggle.setAttribute('aria-checked',String(!!account.observedOn));toggle.setAttribute('aria-label',t("{0} 调度", account.label));
      const needsCheck=account.observedOn===false && (account.observation || account.importPending &&
        (account.holds.length>0 || account.qualityPhase!=='pending' || account.importReadyAt!==null));
      const scope=account.detection??detectionScope(account.groupId);
      const hasMethods=scope.probe || scope.candy || scope.fingerprint;
      const toggleLabel=needsCheck?t('检测后启用'):account.observedOn?t('启用'):t('禁用');
      toggle.toggleAttribute('data-check-required',needsCheck);
      if(!toggle.firstChild)toggle.append(create('span','qo-route-track'),create('span'));
      toggle.lastElementChild.textContent=toggleLabel;
      toggle.disabled=pendingRouting.has(key) || !view.data.online || account.observedOn===null || needsCheck && (!hasMethods || !!account.qualityRunState || account.outsideAccountHours);
      toggle.title=needsCheck && !hasMethods?t("请先在设置中选择该组的质量检测项目"):'';
      toggle.onclick=invoke(async()=>{
        toggle.disabled=true;
        try{
          if(needsCheck)return await run('manual','quality',key);
          await writeRouting();
        }finally{toggle.disabled=false;await refresh();}
      });
      const single=account.singleState==='current'?t("使用中"):'';
      const queueLabel=singleStateLabels[account.singleState];
      const queue=account.singleState!=='current'&&Number.isInteger(account.singlePosition)?t("排队 {0}",account.singlePosition):'';
      const routeText=[single,queueLabel,detailText(account)].filter(Boolean).join(' · ');
      if(!route.firstChild){action.append(toggle);control.append(action,create('small','qo-route-detail'));route.append(control);}
      action.querySelector('.qo-route-queue')?.remove();
      if(queue)action.append(create('small','qo-route-queue',queue));
      control.lastElementChild.textContent=routeText;
      const pictureStamp=JSON.stringify([account.latestPictureId,account.latestPictureAt,account.latestPictureNative,account.latestPictureAnimated,account.label,settings.timeZone,settings.language,gallery.thumbnailRevision]);
      let pic=row.querySelector('.qo-cell-html');
      if(pic?.dataset.pictureStamp!==pictureStamp){
        pic=create('td','qo-cell-html');pic.dataset.pictureStamp=pictureStamp;
        pic.append(account.latestPictureId ? gallery.thumb(account,account.latestPictureId,account.latestPictureAt,{native:account.latestPictureNative,animated:account.latestPictureAnimated}):create('span','qo-thumb-empty',t("暂无截图")));
      }
      const tests=row.querySelector('.qo-cell-run')??create('td','qo-cell-run');
      const group=tests.querySelector('.qo-run-group')??create('div','qo-run-group');
      const manualOnly=account.kind==='key';
      if(manualOnly)tests.replaceChildren(create('small','qo-muted',t('API Key 仅支持手动调度')));
      else if(!group.parentNode)tests.replaceChildren(group);
      const modes=manualOnly?[]:[['html','HTML'],['probe',t("探针")],['candy',t("糖果题")],['fingerprint',t("指纹检测")]];
      if(account.kind==='oauth')modes.push(['dog',t('叮咚鸡')],['ciallo','Ciallo']);
      for(const previous of [...group.children])if(!modes.some(([mode])=>mode===previous.dataset.manualRun))previous.remove();
      for(const [mode,title] of modes){
        const button=group.querySelector(`[data-manual-run="${mode}"]`)??create('button','qo-run-option cursor-interaction');button.dataset.manualRun=mode;
        button.type='button';
        const runKey=`${mode}:${key}`;
        syncManualButton(button,account);
        if(!button.parentNode){
          const icon=create('span','qo-run-icon');icon.append(create('span','qo-run-glyph'));
          button.append(icon,create('span','qo-run-label'));group.append(button);
        }
        button.title=title;
        if(mode==='fingerprint')button.title=t("指纹检测 · 对当前账号连续采样 3 次");
        button.lastElementChild.textContent=mode==='fingerprint'?t('指纹'):mode==='candy' && locale()==='ja'?t('糖果'):title;
        button.setAttribute('aria-label',t("{0} 手动{1}", account.label, title));
        button.onclick=invoke(async()=>{
          if(button.disabled || pendingManualRuns.has(runKey))return;
          if(mode==='dog' || mode==='ciallo')return openMonitor(account,refresh,mode);
          pendingManualRuns.add(runKey);syncVisibleManualButtons(key);
          try{await run('manual',mode,key,undefined,report=>{
            if(mode!=='fingerprint' || !report.total)return;
            if(report.finished===report.total){
              const result=report.stopped?t('中止 {0}',report.stopped):report.fingerprint?evidenceText([report.fingerprint]):
                report.skip?t('跳过 {0}',report.skip):t('已结束');
              notify(account.label+' · '+result);
            }else if(report.stage?.item==='fingerprint'){
              notify(account.label+' · '+t('指纹检测')+' '+(report.stage.samples??0)+'/3');
            }
          });}
          catch(error){await refresh().catch(()=>{});throw error;}
          finally{pendingManualRuns.delete(runKey);syncVisibleManualButtons(key);}
        });
      }
      const restCell=create('td','qo-cell-rest');
      const rest=create('div','qo-rest-time');
      rest.dataset.restUntil=String(account.restUntil??0);
      if(Number.isFinite(account.restSince))rest.dataset.restSince=String(account.restSince);
      rest.toggleAttribute('data-rest-disabled',!settings.restEnabled);
      rest.append(create('span'),create('small','qo-rest-elapsed'));paintRestTime(rest,Date.now());
      const lastTest=create('small','qo-last-quality',t("上次检测时间：暂无"));
      if(Number.isFinite(account.lastTestAt)){
        const stamp=localStamp(account.lastTestAt);
        const timestamp=create('time','',`${stamp.date} ${stamp.time.slice(0,5)}`);
        timestamp.dateTime=new Date(account.lastTestAt).toISOString();
        lastTest.replaceChildren(t("上次检测时间："),timestamp);
      }
      restCell.append(create('span','qo-mobile-label',t("静置时间")),rest,lastTest);
      const stage=create('small','qo-cycle-stage',manualOnly?'':cycleLabel(account,settings));
      restCell.append(stage);
      if(Number.isFinite(account.nextQualityAt) && (account.observation || !account.qualityBlocker) && !account.qualityRunState){
        const stamp=localStamp(account.nextQualityAt);
        const title=account.outsideAccountHours?t("时段内最早"):account.observation?t("观察复测"):t("下次检测");
        const due=create('time','qo-cycle-due',`${title}：${stamp.date} ${stamp.time.slice(0,5)}`);
        due.dateTime=new Date(account.nextQualityAt).toISOString();restCell.append(due);
      }
      if(account.importReadyAt){
        const cooldown=create('small','qo-last-quality');cooldown.dataset.importReadyAt=String(account.importReadyAt);
        paintImportCooldown(cooldown,Date.now());restCell.append(cooldown);
      }
      if(Number.isFinite(account.nextHtmlAt) || account.htmlAutoState){
        const countdown=create('small','qo-last-quality');
        countdown.dataset.nextHtmlAt=String(account.nextHtmlAt??0);
        countdown.dataset.htmlState=account.htmlAutoState??'';
        countdown.title=t("下次 HTML 自动检测");
        paintHtmlCountdown(countdown,Date.now());lastTest.after(countdown);
      }
      for(const [index,cell] of [pick,name,quota,quality,route,pic,restCell,tests].entries()){
        const previous=row.cells[index];
        if(previous===cell)continue;
        if(previous)previous.replaceWith(cell);
        else row.append(cell);
      }
  }
  function groupRow({group,expanded,count,keys,empty}){
    if(empty){
      const row=create('tr'),cell=create('td','qo-empty',(qualityFilter || search.value.trim())?t("没有匹配的账号。"):view.data.online?t("供应商中暂无可用的 ChatGPT 账号。"):t("暂时无法读取本机 Magpie 网关。"));
      cell.colSpan=8;row.append(cell);return row;
    }
    const row=create('tr','qo-group-row'),cell=create('td');cell.colSpan=8;
    const picker=create('label','qo-check qo-group-pick'),box=create('input');box.type='checkbox';box.disabled=!keys.length;
    box.setAttribute('aria-label',t("全选{0}的账号", group.name));
    picker.title=t("选择组内所有账号，包括未显示的账号");picker.append(box);groupChecks.set(box,keys);syncGroup(box,keys);
    box.onchange=()=>{
      for(const key of keys){if(box.checked)selected.add(key);else selected.delete(key);}
      syncSelection();
    };
    const fold=create('button','qo-group-fold',`${expanded?'▾':'▸'} ${group.name} · ${count}`);fold.type='button';
    fold.setAttribute('aria-expanded',String(expanded));fold.disabled=!!search.value.trim();
    fold.onclick=()=>{if(expanded)collapsed.add(group.id);else collapsed.delete(group.id);render();};
    const check=create('button','qo-button qo-group-scan');
    const checkLabel=create('span','',t("降智检测"));checkLabel.dataset.qualityRunLabel='';
    check.append(create('i','qo-monitor-glyph'),checkLabel);check.type='button';check.dataset.run='quality';
    check.title=t("只检测已勾选的账号，支持跨组，不受静置限制");check.onclick=startQuality;
    const master=root.querySelector('.qo-actions [data-run="quality"]');
    check.disabled=master.disabled;checkLabel.textContent=master.querySelector('[data-quality-run-label]').textContent;
    cell.append(picker,check,fold);
    if(group.id)row.oncontextmenu=event=>actions.remove(event,group);
    row.append(cell);return row;
  }
  function updateCountdowns(now){
    for(const node of body.querySelectorAll('[data-paid-until]'))paintSubscriptionTerm(node,now);
    for(const values of body.querySelectorAll('.qo-quota-values[data-refresh-countdowns]'))updateQuotaCountdowns(values,now);
    for(const node of body.querySelectorAll('[data-reset-until]')){
      if(Number(node.dataset.resetUntil)>now){paintResetExpiry(node,now);continue;}
      const key=node.closest('[data-account]')?.dataset.account,account=source[positions.get(key)];
      if(account)syncResetControls(node.closest('.qo-cell-quota'),account,now);
    }
    for(const node of body.querySelectorAll('[data-rest-until]'))paintRestTime(node,now);
    for(const node of body.querySelectorAll('[data-next-html-at]'))paintHtmlCountdown(node,now);
    for(const node of body.querySelectorAll('[data-import-ready-at]'))paintImportCooldown(node,now);
  }
  return {refresh:()=>render(false),scroll:viewport.scroll,showLoad,clearCache:()=>quotaMessages.clear()};
}
