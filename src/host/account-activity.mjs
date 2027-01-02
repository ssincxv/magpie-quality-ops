function outputSpeed(route){
  const {out,ms,ttft,firstText=0,firstReasoning=0,reasoning=0,reasoningHidden,flow=0}=route;
  if(![out,ms,ttft,firstText,firstReasoning,reasoning,flow].every(Number.isFinite) || ttft<=0 || reasoning<0 || reasoning>out)return null;
  if(reasoningHidden && (reasoning<=0 || firstText<=0))return null;
  const answerOnly=reasoning>0 && firstReasoning<=0;
  const start=answerOnly?firstText:firstReasoning>0?Math.min(ttft,firstReasoning):ttft;
  const tokens=answerOnly?out-reasoning:out;
  const duration=ms-start;
  const tail=ms-(reasoning>0 && firstText>0?firstText:ttft);
  if(start<=0 || tokens<=0 || duration<100 || tokens>10*duration || flow>0 && flow*4<tail || duration<1000 && start>4*duration)return null;
  if(reasoning>0 && firstText>0 && (out-reasoning)*(firstText-ttft)>20*reasoning*tail)return null;
  return Math.round(tokens*10000/duration)/10;
}

export function uniqueUsers(accounts,oauthOnly=false){
  const identities=new Map();
  for(const {provider,kind,user,accountKey} of accounts){
    if(typeof user!=='string' || !user || oauthOnly && (provider!=='codex' || kind!=='oauth'))continue;
    const identity=user.toLowerCase();
    identities.set(identity,identities.has(identity)?null:accountKey);
  }
  return identities;
}

export function accountActivity(routes,accounts,now){
  const identities=uniqueUsers(accounts,true),activity=new Map();
  for(const route of routes){
    if(!route || route.canceled || !Array.isArray(route.tries) || !Array.isArray(route.order))continue;
    const attempt=route.tries?.at(-1);
    if(!attempt)continue;
    const seat=route.order.find(item=>item && item.id===attempt.id && item.provider==='codex' && item.kind==='account');
    const identity=seat?.user || seat?.who;
    const key=typeof identity==='string' && identities.get(identity.toLowerCase());
    if(!key)continue;
    const running=!route.done && !attempt.done;
    if(!running && (!route.done || !attempt.done || !(attempt.status>=200 && attempt.status<300) ||
      route.status != null && !(route.status>=200 && route.status<300)))continue;
    const model=[attempt.served,!running && route.served,attempt.wire,attempt.model,seat.model,route.model]
      .find(value=>typeof value==='string' && value.trim())?.trim().replace(/^codex\//,'').slice(0,120);
    const started=Date.parse(route.time),attemptStart=Date.parse(attempt.start);
    const at=running && Number.isFinite(attemptStart)?attemptStart:started+(running?0:Number(route.ms)||0);
    if(!model || !Number.isFinite(at) || at>now+1000)continue;
    const tps=running?null:outputSpeed(route);
    const entry=activity.get(key)??{display:null,measurement:null};
    if(!entry.display || (entry.display.running===running ? entry.display.at<at:running))entry.display={model,running,at,tps};
    if(tps>0 && (!entry.measurement || entry.measurement.at<at))entry.measurement={model,at,tps};
    activity.set(key,entry);
  }
  return activity;
}
