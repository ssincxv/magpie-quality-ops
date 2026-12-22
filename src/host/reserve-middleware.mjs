export function onRequest(body,ctx){
  if(body.magpie_quality_reserve!==true)return;
  delete body.magpie_quality_reserve;
  ctx.state.blockCodex=true;
  return body;
}

export function onAccount(account,ctx){
  if(ctx.state.blockCodex && account.provider==='codex')return {skip:true};
}

export function onProvider(body,ctx){
  if(ctx.state.blockCodex && ctx.provider.id==='codex')return ctx.reject(503,'quality_reserve_only');
}
