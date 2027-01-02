import {t, localized} from './i18n.js';
let stampFormatter;

export function setDisplayTimeZone(zone=''){
  stampFormatter=new Intl.DateTimeFormat('sv-SE',{timeZone:zone||undefined,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
}

setDisplayTimeZone();

export function localStamp(time) {
  const {year,month,day,hour,minute,second}=Object.fromEntries(stampFormatter.formatToParts(time).map(({type,value})=>[type,value]));
  return {date:`${year}-${month}-${day}`,time:`${hour}:${minute}:${second}`};
}

export function localDayBounds(date){
  const day=86400000;
  const utc=Date.parse(`${date}T00:00:00Z`);
  const startOf=(target,reference)=>{
    let before=reference-2*day,after=reference+2*day;
    while(after-before>1){
      const middle=Math.floor((before+after)/2);
      if(localStamp(middle).date<target)before=middle;
      else after=middle;
    }
    return after;
  };
  const tomorrow=utc+day;
  return [startOf(date,utc),startOf(new Date(tomorrow).toISOString().slice(0,10),tomorrow)];
}
export const names=localized({fingerprint:'指纹',probe:'探针',candy:'糖果',html:'HTML',pass:'满血',fail:'降智',unknown:'无法判断',skip:'跳过',limit:'限流',
  usage_cap_reached:'已达到自设的 5 小时用量上限',
  quota_month_full:'30 天额度用尽',
  correct:'通过',incorrect:'答错',known_baseline_missing:'缺少门票基线',probe_unavailable:'无法判定',
  ticket_header_not_exposed:'Magpie 未透传门票响应头',baseline_missing:'缺少门票基线',new_ticket:'上游返回新门票',same_ticket:'门票未变化',
  probe_no_second_ticket:'第二次请求未收到门票',probe_no_first_ticket:'首次请求未收到门票',invalid_ticket_header:'门票响应头无效',probe_http_429:'探针请求返回 429',
  probe_reply_header_unconfigured:'首发缺票：检测时 Codex 供应商未配置 x-codex-turn-state 透传',
  probe_missing_after_passthrough:'已配置门票响应头，首发仍未收到门票',
  probe_setup_required:'门票透传待配置，请打开插件设置',
  quota5h_full:'5 小时额度用尽',quota_week_full:'周额度用尽',known_429:'429 冷却中',login_required:'需要重新登录',
  upstream_429:'上游 429 限流',host_confirmed_429:'宿主已确认 429',unattributed_429:'429 来源未确认',
  host_state_unknown:'宿主登录或冷却状态未核实',quota_unknown:'额度未知',model_not_selected:'请选择检测模型和推理强度',
  model_unavailable:'模型不可用',effort_unavailable:'不支持该强度',resting:'复测静置中',not_sent:'未执行',html_unavailable:'渲染器不可用',
  html_failed:'渲染失败',html_stream_failed:'模型生成失败',html_output_too_large:'HTML 输出超过大小限制',request_timeout:'模型请求超时',image_saved:'已保存截图',transport_error:'请求未完成',incomplete_response:'响应不完整',no_final:'缺少最终答案',
  budget_violation:'请求次数超出上限',host_unreachable:'宿主不可达',readback_mismatch:'宿主状态与预期不符',
  queued:'等待写回调度',prepared:'准备写回调度',sent:'等待宿主确认',uncertain:'调度待核对',conflict:'调度未改动',refused:'调度写回失败',cancelled:'操作已取消',interrupted:'操作已中断',
  restore_blocked:'满血 · 恢复前的可用性检查未通过'});
export function evidenceText(samples) {
  return (samples ?? []).map(sample=>{
    if(sample.item==='fingerprint' && sample.code?.startsWith('fingerprint_')){
      const reason={fingerprint_match:t("匹配"),fingerprint_mismatch:t("不匹配"),fingerprint_pattern:t("数字序列异常"),
        fingerprint_samples:t("有效样本不足"),fingerprint_uncertain:t("置信度不足"),fingerprint_unsupported:t("目标模型未收录"),
        fingerprint_removed:t("模型指纹已移除"),fingerprint_unavailable:t("参考库加载失败")}[sample.code];
      const label=sample.outcome==='unknown'?t("无法判断 · "):'';
      const score=Number.isFinite(sample.probability)?Number((100*sample.probability).toFixed(2))+'%':'';
      return [t("指纹 ")+label+reason,sample.expected && t("目标 ")+sample.expected,sample.prediction && t("最接近 ")+sample.prediction,
        score,sample.valid!=null && sample.valid+'/3',Number.isFinite(sample.threshold) && t('判定门槛 {0}%',sample.threshold),
        sample.partial && t("未完成整组检测")].filter(Boolean).join(' · ');
    }
    if(sample.partial && sample.outcome==='pass')return t("{0} 单项通过 · 未完成整组检测", names[sample.item]??sample.item);
    if(sample.code==='quota_unknown' && sample.unavailableWindows?.length){
      const windows={five:t("5 小时"),week:t("周"),month:t("30 天")};
      return t("{0} 跳过 · {1}额度无有效读数", names[sample.item], sample.unavailableWindows.map(key=>windows[key]).join('、'));
    }
    if(sample.item==='probe' && !['gate_closed','not_sent'].includes(sample.outcome)){
      if(sample.outcome==='pass')return t("探针 满血");
      if(sample.outcome==='limit')return t("探针 限流 · {0}", names[sample.code]??sample.code);
      if(sample.outcome==='fail')return t("探针 降智");
      const reason=names[sample.code];
      return reason?t("探针 无法判定 · {0}", reason):t("探针 无法判定");
    }
    const item=names[sample.item] ?? (sample.item==='检测'?t('检测'):sample.item);
    const result=sample.answer ? `${sample.answer}${sample.outcome==='fail' ? ' ≠ 21':''}` : names[sample.code] ?? names[sample.outcome] ?? sample.code ?? sample.outcome;
    return `${item} ${result}`;
  }).map((text,index)=>samples[index].reviewRequired?t("{0} · 在途业务待复核", text):text).join(' · ');
}
export function notify(message) {
  const node=document.querySelector('[data-feedback]'); node.textContent=message;node.hidden=!message;
}
export function qualitySchedule(data) {
  if(!data.settings.enabled)return t("自动质量检测已暂停，仍可手动检测");
  const groups=new Map((data.groups??[]).map(group=>[group.id,group]));
  const enabled=data.accounts.some(account=>{
    const plan=groups.get(account.groupId)??data.settings;
    const methods=account.detection??plan;
    return (plan===data.settings ? plan.ungroupedEnabled : plan.enabled) && (methods.probe || methods.candy || methods.fingerprint);
  });
  if(data.accounts.length && !enabled)return t("自动质量检测已关闭");
  if (!data.online) return t("等候网关连接");
  if (!data.accounts.length) return t("等候供应商 ChatGPT 账号");
  const next=data.nextQualityAt?localStamp(data.nextQualityAt).time:t("待排期");
  if(data.settings.singleAccount){
    const currents=data.accounts.filter(account=>account.singleState==='current');
    const waiting=data.accounts.filter(account=>account.singlePosition!==null && account.singlePosition!==undefined).length;
    if(currents.length>1)return t("单账号模式 · 使用中 {0} 个 · 等待 {1} 个 · 下次检测 {2}",currents.length,waiting,next);
    return currents.length?t("单账号模式 · 使用中 {0} · 等待 {1} 个 · 下次检测 {2}",currents[0].label,waiting,next):t("单账号模式 · 暂无可用满血账号 · 等待 {0} 个 · 下次检测 {1}",waiting,next);
  }
  if (!data.nextQualityAt) return t("当前没有可定时检测的账号");
  return t("下次质量检测 {0}", next);
}
export function invoke(fn) { return (...args)=>Promise.resolve().then(()=>fn(...args)).catch(error=>notify(error.message)); }
