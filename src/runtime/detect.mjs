import { admitsProbe, decideRound } from '../domain/verdict.mjs';
import { candyPrompt, scoreCandy } from '../domain/candy.mjs';
import { runFingerprint } from '../domain/fingerprint.mjs';
import { modelIssue } from '../domain/settings.mjs';
import { preflight, quotaIsCurrent, requiredWindowKeys } from '../host/eligibility.mjs';
import { capReached } from '../db/stability.mjs';

const uncertainTickets=new Set(['probe_no_first_ticket','probe_missing_after_passthrough','probe_no_second_ticket',
  'new_ticket','invalid_ticket_header','transport_error','request_timeout','incomplete_response']);

function nextCheck(items,settings){
  if(!items.includes('candy') && (settings.candy || !settings.fingerprint || items.includes('fingerprint')))return 'candy';
  if(settings.fingerprint && !items.includes('fingerprint'))return 'fingerprint';
}

export async function runChecks({db,host, account, settings, items, before, context, reserve, finishAttempt, stillCurrent, now, signal, render, channel='direct'}) {
  const currentQuota=()=>quotaIsCurrent(snapshot.quota,context.latestStatus?.(snapshot.quota),now());
  const blocked=()=>preflight(snapshot,{...context,now:now()}) ?? modelIssue(settings,account) ??
    (!currentQuota()?'quota_unknown':!context.manual && (settings.singleAccount || settings.quotaProtection) &&
      capReached(db,account.accountKey,snapshot.quota)?'usage_cap_reached':null);
  const evidence=[];
  const authentication=[];
  let snapshot;
  let image=null;
  let stopped=false;
  let verifyTicket=false;
  let skipReason=null;
  for (const item of items) {
    if (stopped) {evidence.push({item,outcome:'not_sent'});continue;}
    if (!stillCurrent() || signal.aborted) throw Error('job_cancelled');
    snapshot=await host.eligibility(account,settings.model,{refresh:false,quotaSince:context.quotaSince});
    if (blocked()==='quota_unknown') snapshot=await host.eligibility(account,settings.model,{refresh:true,quotaSince:context.quotaSince});
    if(snapshot.quota?.report?.plan)await context.checkSubscription?.(snapshot);
    const reason=blocked();
    if (reason) {
      skipReason=reason; stopped=true;
      const unavailable=reason==='quota_unknown' ? requiredWindowKeys(snapshot.quota).filter(key=>snapshot.quota[key]?.state==='unknown') : [];
      evidence.push({item,outcome:'gate_closed',code:reason,...(unavailable.length?{unavailableWindows:unavailable}:{})});continue;
    }
    if(item==='probe' && snapshot.ticketHeaderConfigured===false){
      skipReason='probe_setup_required';
      evidence.push({item,outcome:'gate_closed',code:skipReason,gatewayRequestCount:0});
      continue;
    }
    if (item==='probe' && (!admitsProbe(host.capabilities.probe) || context.probeDisabled) || item==='html' && !render) {
      evidence.push({item,outcome:item==='probe'?'unknown':'unavailable',code:`${item}_unavailable`});continue;
    }
    if (!reserve(item) || signal.aborted) throw Error('job_cancelled');
    const initial=context.latestStatus?.(snapshot.quota);
    const guard=()=>{
      if(!stillCurrent() || blocked())return false;
      const latest=context.latestStatus?.(snapshot.quota);
      if(!latest || latest===initial)return true;
      return latest.providerOn!==false && !preflight({...snapshot,...latest,quota:latest.quota??snapshot.quota},{...context,now:now()});
    };
    let sample;
    try {
      if(item==='fingerprint'){
        sample=await runFingerprint({db,host,account,settings,signal,onSample:context.onSample,stillCurrent:guard,recheck:async()=>{
          snapshot=await host.eligibility(account,settings.model,{refresh:false,quotaSince:context.quotaSince});
          if(snapshot.quota?.report?.plan)await context.checkSubscription?.(snapshot);
          return blocked();
        }});
        if(sample.outcome==='gate_closed')skipReason=sample.code;
      }else if (item==='probe') {
        const probe=await host.probeOnce(account,settings,signal,guard);
        sample={outcome:probe.outcome,code:probe.code ?? probe.outcome,wireRequestCount:probe.wireRequestCount ?? null};
        if(probe.outcome==='unknown' && probe.code==='probe_no_first_ticket') {
          if(snapshot.ticketHeaderConfigured===true)sample.code='probe_missing_after_passthrough';
        }
        if(probe.gatewayRequestCount!==undefined)sample.gatewayRequestCount=probe.gatewayRequestCount;
        if (!['pass','fail','baseline_missing','known_baseline_missing','limit','unavailable','unknown','model_unavailable'].includes(sample.outcome)) sample={...sample,outcome:'unknown',code:'invalid_verdict'};
        if(host.capabilities.probe.maxWire===0 && !['known_baseline_missing','baseline_missing','unknown','unavailable'].includes(sample.outcome)) sample={...sample,outcome:'unknown',code:'invalid_verdict'};
      } else {
        const html=item==='html';
        const send=channel==='bps' ? host.runBpsCandy?.bind(host):host.runPinned.bind(host);
        const reply=send ? await send(account,settings,html ? settings.htmlPrompt : candyPrompt,
          html ? '只输出可独立渲染的完整 HTML。' : '只输出最终答案数字，不要解释。',signal,{mode:html?'html':undefined,guard}) : {outcome:'unavailable',code:'bps_unavailable'};
        if(reply.authEvidence && host.capabilities.credentialEvidence && channel==='direct' && reply.authEvidence.accountKey===account.accountKey){
          const {outcome,epoch,direct,revocationCode}=reply.authEvidence;
          authentication.push({item,outcome,epoch,direct,revocationCode});
        }
        if (reply.outcome!=='completed') sample={outcome:reply.outcome,code:reply.code};
        else if (html) {
          try {image=await render(reply.text,signal);sample={outcome:'captured',code:'image_saved'};}
          catch {sample={outcome:'unknown',code:signal.aborted?'interrupted':'html_failed'};}
        }
        else sample=scoreCandy(reply.text);
        sample.wireRequestCount=reply.wireRequestCount ?? null;
      }
    } catch(error) {
      if(error.message==='subscription_changed')throw error;
      const timedOut=error?.name==='TimeoutError' || error?.code==='ETIMEDOUT';
      sample={outcome:'unknown',code:signal.aborted?'interrupted':timedOut?'request_timeout':'transport_error'};
    }
    const budget=item==='fingerprint'?3:item==='probe'?host.capabilities.probe.maxWire??2:1;
    if (sample.wireRequestCount>budget || sample.gatewayRequestCount>2) {sample.outcome='unknown';sample.code='budget_violation';image=null;}
    stopped=['limit','model_unavailable','gate_closed'].includes(sample.outcome) ||
      ['budget_violation','interrupted','probe_http_429','gateway_http_429','unattributed_429'].includes(sample.code);
    if(item==='probe'){
      if(sample.code==='new_ticket' && sample.outcome==='fail')sample.outcome='unknown';
      if(sample.outcome==='model_unavailable' || sample.code==='model_unavailable'){
        sample.outcome='gate_closed';
        sample.code=skipReason='model_unavailable';
        stopped=true;
      }
      if(!['pass','fail','limit','gate_closed'].includes(sample.outcome))sample.outcome='unknown';
      verifyTicket=channel==='direct' && !stopped && sample.outcome==='unknown' &&
        (uncertainTickets.has(sample.code) || /^gateway_http_[45][0-9]{2}$/.test(sample.code));
    }
    if(channel==='direct' && item!=='html' && sample.outcome==='fail')stopped=true;
    const extra=verifyTicket && !stopped && sample.outcome==='unknown' && item===items.at(-1) && nextCheck(items,settings);
    if(extra)items.push(extra);
    if(context.verifyPlan)await context.verifyPlan();
    finishAttempt(item,sample,extra);
    evidence.push({item,...sample});
  }
  const outcomes=evidence.map(sample=>sample.code==='known_429' && sample.outcome==='gate_closed'?'limit':sample.outcome);
  const html=items[0]==='html';
  const probeCode=evidence.find(sample=>sample.item==='probe')?.code;
  const retryProbe=verifyTicket || context.serving && ['unknown','model_unavailable'].includes(probeCode);
  const quality=html ? {category:image ? 'html':outcomes.includes('limit') ? 'limit':skipReason ? 'skip':'unknown',afterQuality:before,
    holdsToAdd:outcomes.includes('limit') ? ['limit']:[],holdsToRelease:[]} : decideRound(before,items,outcomes,{direct:channel==='direct',retryProbe});
  const authSamples=items.map((item,index)=>authentication.find(sample=>sample.item===item) ?? {item,outcome:outcomes[index]});
  if(channel!=='direct') {
    for(const sample of evidence)sample.channel=channel;
    if(quality.holdsToAdd.includes('limit')) quality.holdsToAdd=quality.holdsToAdd.filter(reason=>reason!=='limit');
  }
  return {...quality,evidence,snapshot,skipReason,image,authSamples};
}
