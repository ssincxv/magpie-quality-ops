import {detectionHeaders,rememberGatewayRef} from './detection-session.mjs';

function routeCookies(headers) {
  return (headers.getSetCookie?.() ?? []).map(line=>line.split(';',1)[0])
    .filter(cookie=>/^__(?:cflb|oailb)=[\x21-\x2b\x2d-\x3a\x3c-\x7e]+$/.test(cookie)).join('; ');
}

export async function probeTickets(host,account,settings,signal,stillCurrent=()=>true) {
  const body={model:`codex/${settings.model}`,reasoning:{effort:settings.effort},input:'Reply with 1.',store:false,stream:false};
  const headers=detectionHeaders();
  let baseline;
  let count=0;
  const unknown=code=>({outcome:'unknown',code,gatewayRequestCount:count});
  try {
    while(count<2){
      if(signal?.aborted || !stillCurrent())return unknown('interrupted');
      const response=await host.request('/v1/responses',{method:'POST',pin:account.pin,signal,timeout:45000,headers,body,
        guard:()=>!signal?.aborted && stillCurrent(),onSend:()=>{count++;}});
      const payload=await response.json().catch(()=>null);
      if(response.status!==429 && ['model_not_found','model_unavailable'].includes(payload?.error?.code)){
        return {outcome:'model_unavailable',code:'model_unavailable',gatewayRequestCount:count};
      }
      if(response.status!==200){
        if(response.status===429){
          const limited=await host.rateLimitResult(account,settings.model,payload);
          return limited.outcome==='limit'?{...limited,gatewayRequestCount:count}:unknown('probe_http_429');
        }
        return unknown(`gateway_http_${response.status}`);
      }
      rememberGatewayRef(host.detectionStore,account,headers,payload);
      if(payload?.status!=='completed' || payload.error || !Array.isArray(payload.output))return unknown('incomplete_response');
      const ticket=response.headers.get('x-codex-turn-state');
      if(ticket!==null && !/^[\x21-\x7e]{1,4096}$/.test(ticket))return unknown('invalid_ticket_header');
      if(count===2){
        if(!ticket)return unknown('probe_no_second_ticket');
        const changed=ticket!==baseline;
        return {outcome:changed?'unknown':'pass',code:changed?'new_ticket':'same_ticket',gatewayRequestCount:count};
      }
      if(!ticket)return unknown('probe_no_first_ticket');
      baseline=ticket;
      headers['x-codex-turn-state']=ticket;
      const cookies=routeCookies(response.headers);
      if(cookies)headers.cookie=cookies;
    }
  }catch{return unknown(signal?.aborted || !stillCurrent()?'interrupted':'transport_error');}
}
