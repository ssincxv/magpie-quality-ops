export function onRequest(body,ctx){
  const {magpie_quality_probe:tag,magpie_quality_excluded:excluded,magpie_quality_allowed:allowed,magpie_quality_reserve:reserve}=body;
  if(tag===undefined && excluded===undefined && allowed===undefined && reserve===undefined)return;
  if(typeof tag==='string' && /^[a-f0-9]{64}$/.test(tag))ctx.state.probeTag=tag;
  if(Array.isArray(excluded))ctx.state.excludedCodex=new Set(excluded);
  if(Array.isArray(allowed))ctx.state.allowedCodex=new Set(allowed);
  if(reserve===true)ctx.state.blockCodex=true;
  delete body.magpie_quality_probe;
  delete body.magpie_quality_excluded;
  delete body.magpie_quality_allowed;
  delete body.magpie_quality_reserve;
  return body;
}

export function onAccount(account,ctx){
  const {blockCodex,excludedCodex,allowedCodex}=ctx.state;
  if(account.provider==='codex' && (blockCodex || excludedCodex?.has(account.ref) ||
    allowedCodex && !allowedCodex.has(account.ref)))return {skip:true};
}

export function onResponse(body,ctx){
  const tag=ctx.state.probeTag;
  if(tag && ctx.account?.provider==='codex' && ctx.account.ref && ctx.status>=200 && ctx.status<300){
    return {...body,magpie_quality_probe:{tag,ref:ctx.account.ref}};
  }
}

export function onProvider(body,ctx){
  if(ctx.state.blockCodex && ctx.provider.id==='codex')return ctx.reject(503,'quality_reserve_only');
}
